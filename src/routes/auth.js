import { z } from 'zod'
import qrcode from 'qrcode'
import { config } from '../config.js'
import { query, withTransaction } from '../db/pool.js'
import { consumeAccountToken, issueAccountToken } from '../lib/accountTokens.js'
import {
  CSRF_COOKIE,
  createCsrfToken,
  csrfCookieOptions,
  csrfTokenIsValid,
  isBrowserRequest,
} from '../lib/csrf.js'
import { HttpError } from '../lib/httpError.js'
import {
  clearLoginThrottle,
  progressiveDelayMs,
  readLoginThrottle,
  registerLoginFailure,
  retryAfterSeconds,
  sleep,
} from '../lib/loginThrottle.js'
import { dummyHashPromise, hashPassword, verifyPassword } from '../lib/password.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import {
  hashSessionToken,
  issueSession,
  revokeAllSessions,
  revokeSession,
  sessionCookieOptions,
} from '../lib/session.js'
import {
  createChallengeToken,
  createRecoveryCodes,
  hashRecoveryCode,
  hashToken,
  newTotpSecret,
  totpFor,
  verifyTotp,
} from '../lib/twoFactor.js'
import { emailField, loginSchema, passwordField, signupSchema } from '../lib/validation.js'

const PUBLIC_USER_COLUMNS = 'id, email, display_name, role, email_verified_at, created_at'

// Generic login failure message to prevent user-enumeration oracle (BUG-07-04)
const LOGIN_FAILED_MESSAGE = 'ایمیل یا رمز عبور نادرست است'

/**
 * Helper to throw 429 with Retry-After header for login throttling.
 */
function tooManyAttempts(retryAfter) {
  return new HttpError(429, 'تعداد تلاش‌های ورود بیش از حد مجاز است. لطفاً بعداً تلاش کنید.', {
    code: 'too_many_attempts',
    retryAfter: Math.max(1, retryAfter),
    headers: { 'Retry-After': String(Math.max(1, retryAfter)) },
  })
}

function toPublicUser(row) {
  return {
    id: String(row.id),
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    emailVerified: Boolean(row.email_verified_at),
    createdAt: row.created_at,
  }
}

function parseBody(schema, body) {
  const result = schema.safeParse(body ?? {})
  if (result.success) return result.data

  const fields = {}
  for (const issue of result.error.issues) {
    const key = issue.path[0]
    if (typeof key === 'string' && !fields[key]) fields[key] = issue.message
  }
  throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}

function setSessionCookie(reply, token) {
  reply.setCookie(config.session.cookieName, token, sessionCookieOptions())
  reply.setCookie(CSRF_COOKIE, createCsrfToken(hashSessionToken(token)), csrfCookieOptions())
}

function assertBrowserCsrf(request) {
  if (isBrowserRequest(request) && !csrfTokenIsValid(request)) {
    throw new HttpError(403, 'نشانهٔ امنیتی (CSRF) نامعتبر است؛ صفحه را تازه کنید', {
      code: 'csrf_token_invalid',
    })
  }
}

function ipLimitConfig(rateLimit) {
  return { rateLimit: { ...rateLimit, keyGenerator: ipRateLimitKey } }
}

/**
 * اعلان ایمیلی را در صف می‌گذارد. transport پیش‌فرض (log) چیزی ارسال نمی‌کند،
 * پس تا وصل‌شدن سرویس ایمیل این ردیف‌ها در صف می‌مانند و در SLO دیده می‌شوند.
 */
async function enqueueAccountEmail({ recipient, template, token }) {
  await query(
    `INSERT INTO notification_outbox (recipient, template, payload)
     VALUES ($1, $2, $3::jsonb)`,
    [recipient, template, JSON.stringify({ token })],
  )
}

/**
 * ۲FA setup helper: generates secret, otpauth URL, QR code data URL, and recovery codes.
 * BUG-07-02: Requires step-up authentication before calling.
 */
async function setupTwoFactor(userId, { runQuery = query } = {}) {
  const secret = newTotpSecret()
  const { rows } = await runQuery('SELECT email FROM users WHERE id = $1', [userId])
  const user = rows[0]
  if (!user) throw new HttpError(404, 'حساب پیدا نشد', { code: 'not_found' })

  const totp = totpFor(secret, user.email)
  const otpauthUrl = totp.toString()
  const qrDataUrl = await qrcode.toDataURL(otpauthUrl)
  const recoveryCodes = createRecoveryCodes(10)

  // Store secret temporarily (not enabled yet); user must verify a code via /2fa/enable
  await runQuery(
    `UPDATE users SET totp_secret = $1, updated_at = now() WHERE id = $2`,
    [secret, userId],
  )

  return { secret, otpauthUrl, qrDataUrl, recoveryCodes }
}

/**
 * عامل دوم را مصرف می‌کند: TOTP فقط اگر گام زمانی‌اش از آخرین گام مصرف‌شده جلوتر
 * باشد (UPDATE شرطی = ضد replay حتی با درخواست هم‌زمان)، یا کد بازیابی یک‌بارمصرف.
 */
async function consumeSecondFactor({ userId, secret, email, code, runQuery = query }) {
  if (/^\d{6}$/.test(code)) {
    const step = verifyTotp(secret, email, code)
    if (step === null) return false
    const { rowCount } = await runQuery(
      `UPDATE users SET totp_last_step = $2
        WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2)`,
      [userId, step],
    )
    return rowCount === 1
  }
  const { rowCount } = await runQuery(
    `UPDATE user_recovery_codes SET used_at = now()
      WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL`,
    [userId, hashRecoveryCode(code)],
  )
  return rowCount === 1
}

export async function authRoutes(app) {
  // هیچ پاسخ احراز هویتی نباید در مرورگر یا پروکسی کش شود.
  app.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
  })

  app.post('/signup', { config: ipLimitConfig(config.auth.signupRateLimit) }, async (request, reply) => {
    const data = parseBody(signupSchema, request.body)
    const passwordHash = await hashPassword(data.password)

    let user
    try {
      const { rows } = await query(
        `INSERT INTO users (email, display_name, password_hash)
         VALUES ($1, $2, $3)
         RETURNING ${PUBLIC_USER_COLUMNS}`,
        [data.email, data.displayName, passwordHash],
      )
      user = rows[0]
    } catch (error) {
      if (error.code === '23505') {
        throw new HttpError(409, 'این ایمیل قبلاً ثبت شده است', {
          code: 'email_taken',
          fields: { email: 'این ایمیل قبلاً ثبت شده است؛ اگر حساب دارید وارد شوید' },
        })
      }
      throw error
    }

    // حساب تازه نباید قفل از تلاش‌های قبلی داشته باشد.
    await clearLoginThrottle({ email: data.email }).catch(() => {})

    // ایمیل تأیید مالکیت؛ شکست این مرحله نباید ثبت‌نام را خراب کند.
    try {
      const token = await issueAccountToken({
        userId: user.id,
        purpose: 'email_verification',
        ttlMinutes: config.auth.emailVerificationTtlMinutes,
        ip: request.ip,
      })
      if (token) {
        await enqueueAccountEmail({ recipient: user.email, template: 'email_verification', token })
      }
    } catch (error) {
      request.log.warn({ err: error }, 'ارسال ایمیل تأیید در ثبت‌نام ناموفق بود')
    }

    // ثبت‌نام = ورود؛ همان نشست امن ساخته می‌شود.
    const { token } = await issueSession({
      userId: user.id,
      ip: request.ip,
      userAgent: request.headers['user-agent'],
    })
    setSessionCookie(reply, token)

    return reply.code(201).send({ user: toPublicUser(user) })
  })

  app.post('/login', { config: ipLimitConfig(config.auth.loginRateLimit) }, async (request, reply) => {
    const data = parseBody(loginSchema, request.body)

    // قفل بر اساس حساب، مستقل از IP: یک ایمیل (حتی ناموجود) بعد از چند شکست
    // از هر IP دیگری هم رد می‌شود، پس credential stuffing کند می‌شود.
    const throttle = await readLoginThrottle({ email: data.email })
    if (throttle.lockedUntil && new Date(throttle.lockedUntil).getTime() > Date.now()) {
      throw tooManyAttempts(retryAfterSeconds(throttle.lockedUntil))
    }

    const { rows } = await query(
      `SELECT id, email, display_name, role, status, password_hash,
              email_verified_at, created_at, totp_enabled_at
         FROM users
        WHERE email = $1`,
      [data.email],
    )
    const existing = rows[0]

    // حتی وقتی کاربر وجود ندارد، هزینه‌ی بررسی رمز پرداخت می‌شود تا زمان پاسخ
    // وجود/عدم وجود حساب را لو ندهد.
    const storedHash = existing?.password_hash ?? (await dummyHashPromise)
    const passwordCheck = await verifyPassword(data.password, storedHash)

    // حساب غیرفعال هم شکست حساب می‌شود؛ وگرنه نبودِ قفل پس از چند تلاش لو می‌داد رمز درست است.
    if (!existing || !passwordCheck.ok || existing.status !== 'active') {
      const outcome = await registerLoginFailure({ email: data.email })

      // تأخیر تدریجی: تلاش پیاپی کند می‌شود بدون اینکه کاربر عادی آسیب ببیند.
      await sleep(progressiveDelayMs({ failures: outcome.failures }))

      if (outcome.lockedUntil) throw tooManyAttempts(retryAfterSeconds(outcome.lockedUntil))

      // پیام یکسان برای «ایمیل ناشناس» و «رمز غلط» — جلوگیری از user-enumeration oracle (BUG-07-04)
      throw new HttpError(401, LOGIN_FAILED_MESSAGE, { code: 'invalid_credentials' })
    }

    if (existing.totp_enabled_at) {
      const challengeToken = createChallengeToken()
      await withTransaction(async (client) => {
        const runQuery = (text, params) => client.query(text, params)
        await runQuery('SELECT id FROM users WHERE id = $1 FOR UPDATE', [existing.id])
        await runQuery(
          `DELETE FROM two_factor_challenges
            WHERE user_id = $1 AND (expires_at < now() OR consumed_at IS NOT NULL OR consumed_at IS NULL)`,
          [existing.id],
        )
        await runQuery(
          `INSERT INTO two_factor_challenges (user_id, token_hash, expires_at)
           VALUES ($1, $2, now() + interval '5 minutes')`,
          [existing.id, hashToken(challengeToken)],
        )
      })
      return reply.code(202).send({
        requires2fa: true,
        challengeToken,
        expiresIn: 300,
      })
    }

    // رمز درست (بدون نیاز به 2FA): شمارنده‌ی تلاش‌های ناموفق پاک می‌شود.
    await clearLoginThrottle({ email: data.email }).catch(() => {})

    // اگر پارامترهای رمزگذاری عوض شده باشند، hash به‌روز می‌شود.
    const upgradedHash = passwordCheck.needsRehash ? await hashPassword(data.password) : null

    const issued = await withTransaction(async (client) => {
      const runQuery = (text, params) => client.query(text, params)
      const { rows: updatedRows } = await runQuery(
        `UPDATE users
            SET last_login_at = now(),
                updated_at = now(),
                password_hash = COALESCE($2, password_hash)
          WHERE id = $1 AND status = 'active'
          RETURNING ${PUBLIC_USER_COLUMNS}`,
        [existing.id, upgradedHash],
      )
      if (!updatedRows[0]) {
        throw new HttpError(401, LOGIN_FAILED_MESSAGE, { code: 'invalid_credentials' })
      }
      // قبل از انتشار نشست جدید، همه‌ی نشست‌های قبلی را باطل می‌کنیم (جلوگیری از session fixation)
      await revokeAllSessions(existing.id, { runQuery })
      const { token } = await issueSession({
        userId: existing.id,
        ip: request.ip,
        userAgent: request.headers['user-agent'],
        mfaVerified: false,
        runQuery,
      })
      return { user: updatedRows[0], token }
    })
    setSessionCookie(reply, issued.token)

    return { user: toPublicUser(issued.user) }
  })
  app.post(
    '/forgot-password',
    { config: ipLimitConfig(config.auth.forgotPasswordRateLimit) },
    async (request, reply) => {
      const data = parseBody(z.object({ email: emailField }), request.body)

      const { rows } = await query('SELECT id, email, status FROM users WHERE email = $1', [data.email])
      const user = rows[0]

      if (user && user.status === 'active') {
        const token = await issueAccountToken({
          userId: user.id,
          purpose: 'password_reset',
          ttlMinutes: config.auth.passwordResetTtlMinutes,
          ip: request.ip,
        })
        if (token) {
          await enqueueAccountEmail({ recipient: user.email, template: 'password_reset', token })
        }
      }

      return reply.code(202).send({ ok: true })
    },
  )

  // مصرف توکن: رمز عوض می‌شود، همه‌ی نشست‌ها باطل و قفل حساب باز می‌شود.
  // BUG-07-05: Also clear old lockout columns if they still exist.
  app.post(
    '/reset-password',
    { config: ipLimitConfig(config.auth.resetPasswordRateLimit) },
    async (request) => {
      const data = parseBody(
        z.object({ token: z.string().trim().min(20).max(200), password: passwordField }),
        request.body,
      )

      const passwordHash = await hashPassword(data.password)
      const resetEmail = await withTransaction(async (client) => {
        const runQuery = (text, params) => client.query(text, params)
        const userId = await consumeAccountToken({ token: data.token, purpose: 'password_reset', runQuery })
        if (!userId) {
          throw new HttpError(400, 'لینک بازیابی نامعتبر است', { code: 'invalid_token' })
        }

        const { rows: resetRows } = await runQuery(
          `UPDATE users
              SET password_hash = $2,
                  totp_secret = CASE WHEN email_verified_at IS NULL THEN NULL ELSE totp_secret END,
                  totp_enabled_at = CASE WHEN email_verified_at IS NULL THEN NULL ELSE totp_enabled_at END,
                  totp_last_step = CASE WHEN email_verified_at IS NULL THEN NULL ELSE totp_last_step END,
                  updated_at = now()
            WHERE id = $1 AND status = 'active'
            RETURNING email, email_verified_at`,
          [userId, passwordHash],
        )
        const row = resetRows[0]
        if (!row) throw new HttpError(400, 'لینک بازیابی نامعتبر است', { code: 'invalid_token' })
        if (!row.email_verified_at) {
          await runQuery('DELETE FROM user_recovery_codes WHERE user_id = $1', [userId])
        }

        await runQuery(
          `UPDATE account_tokens SET consumed_at = now() WHERE user_id = $1 AND purpose = 'password_reset' AND consumed_at IS NULL`,
          [userId],
        )
        await revokeAllSessions(userId, { runQuery })
        await runQuery('DELETE FROM two_factor_challenges WHERE user_id = $1', [userId])
        return row.email
      })

      if (resetEmail) await clearLoginThrottle({ email: resetEmail }).catch(() => {})

      return { ok: true }
    },
  )

  // تأیید ایمیل با توکن یک‌بارمصرف.
  app.post(
    '/verify-email',
    { config: ipLimitConfig(config.auth.verifyEmailRateLimit) },
    async (request) => {
      const data = parseBody(z.object({ token: z.string().trim().min(20).max(200) }), request.body)

      await withTransaction(async (client) => {
        const runQuery = (text, params) => client.query(text, params)
        const userId = await consumeAccountToken({ token: data.token, purpose: 'email_verification', runQuery })
        if (!userId) {
          throw new HttpError(400, 'لینک تأیید ایمیل نامعتبر است', { code: 'invalid_token' })
        }

        await runQuery(
          `UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1`,
          [userId],
        )
      })
      return { ok: true, emailVerified: true }
    },
  )

  // ارسال دوباره‌ی ایمیل تأیید برای کاربر وارد نشده؛ حداقل فاصله بین دو ارسال
  app.post(
    '/resend-verification',
    { config: ipLimitConfig(config.auth.verifyEmailRateLimit) },
    async (request) => {
      assertBrowserCsrf(request)
      if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })

      const { rows } = await query('SELECT id, email, email_verified_at FROM users WHERE id = $1', [
        request.authUser.id,
      ])
      const user = rows[0]
      if (!user) throw new HttpError(401, 'حساب پیدا نشد', { code: 'unauthorized' })
      if (user.email_verified_at) return { ok: true, alreadyVerified: true }

      const token = await issueAccountToken({
        userId: request.authUser.id,
        purpose: 'email_verification',
        ttlMinutes: config.auth.emailVerificationTtlMinutes,
        ip: request.ip,
        minIntervalSeconds: config.auth.accountTokenMinIntervalSeconds,
      })
      if (token) {
        await enqueueAccountEmail({ recipient: user.email, template: 'email_verification', token })
      }

      return { ok: true, alreadyVerified: false }
    },
  )

  // مرحله دوم ورود: توکن یک‌بارمصرف + کد TOTP یا کد بازیابی.
  app.post(
    '/2fa/verify',
    { config: ipLimitConfig(config.auth.twoFactorRateLimit) },
    async (request, reply) => {
      const data = parseBody(
        z.object({
          challengeToken: z.string().trim().min(20).max(200),
          code: z.string().trim().min(6).max(20),
        }),
        request.body,
      )

      const outcome = await withTransaction(async (client) => {
        const runQuery = (text, params) => client.query(text, params)
        const { rows } = await runQuery(
          `SELECT c.id, c.user_id, c.token_hash, c.attempts, u.email, u.display_name, u.role,
                  u.status, u.totp_secret, u.totp_enabled_at,
                  u.email_verified_at, u.created_at
             FROM two_factor_challenges c
             JOIN users u ON u.id = c.user_id
            WHERE c.token_hash = $1 AND c.consumed_at IS NULL AND c.expires_at > now()
            FOR UPDATE OF c, u`,
          [hashToken(data.challengeToken)],
        )
        const challenge = rows[0]
        if (!challenge || challenge.attempts >= 5 || challenge.status !== 'active' || !challenge.totp_enabled_at) {
          return { status: 'invalid_challenge' }
        }

        const throttle = await readLoginThrottle({ email: challenge.email })
        if (throttle.lockedUntil && new Date(throttle.lockedUntil).getTime() > Date.now()) {
          return { status: 'throttled', retryAfter: retryAfterSeconds(throttle.lockedUntil) }
        }

        const valid = await consumeSecondFactor({
          userId: challenge.user_id,
          secret: challenge.totp_secret,
          email: challenge.email,
          code: data.code,
          runQuery,
        })

        if (!valid) {
          const { rows: attemptRows } = await runQuery(
            `UPDATE two_factor_challenges
                SET attempts = attempts + 1,
                    consumed_at = CASE WHEN attempts + 1 >= 5 THEN now() ELSE consumed_at END
              WHERE id = $1
              RETURNING attempts`,
            [challenge.id],
          )
          return {
            status: 'invalid_code',
            email: challenge.email,
            attemptsLeft: Math.max(0, 5 - Number(attemptRows[0]?.attempts ?? 5)),
          }
        }

        const { rowCount: consumedChallenge } = await runQuery(
          `UPDATE two_factor_challenges
              SET consumed_at = now()
            WHERE id = $1 AND consumed_at IS NULL`,
          [challenge.id],
        )
        if (consumedChallenge === 0) {
          throw new HttpError(401, 'کد ورود نامعتبر است؛ دوباره تلاش کنید', {
            code: 'invalid_challenge',
          })
        }
        await runQuery(`UPDATE users SET last_login_at = now(), updated_at = now() WHERE id = $1`, [challenge.user_id])
        await revokeAllSessions(challenge.user_id, { runQuery })
        const { token } = await issueSession({
          userId: challenge.user_id,
          ip: request.ip,
          userAgent: request.headers['user-agent'],
          mfaVerified: true,
          runQuery,
        })
        return { status: 'ok', challenge, token }
      })

      if (outcome.status === 'invalid_challenge') {
        throw new HttpError(401, 'کد ورود نامعتبر است؛ دوباره تلاش کنید', { code: 'invalid_challenge' })
      }
      if (outcome.status === 'throttled') {
        throw tooManyAttempts(outcome.retryAfter)
      }
      if (outcome.status === 'invalid_code') {
        const failure = await registerLoginFailure({ email: outcome.email }).catch(() => null)
        if (failure?.lockedUntil && new Date(failure.lockedUntil).getTime() > Date.now()) {
          throw tooManyAttempts(retryAfterSeconds(failure.lockedUntil))
        }
        if (failure?.delayMs) {
          await new Promise((resolve) => setTimeout(resolve, failure.delayMs))
        }
        throw new HttpError(401, 'کد ورود نادرست است', {
          code: 'invalid_code',
          fields: { code: 'کد را بررسی کنید', attemptsLeft: String(outcome.attemptsLeft) },
        })
      }

      await clearLoginThrottle({ email: outcome.challenge.email }).catch(() => {})
      setSessionCookie(reply, outcome.token)

      return {
        user: {
          id: String(outcome.challenge.user_id),
          email: outcome.challenge.email,
          displayName: outcome.challenge.display_name,
          role: outcome.challenge.role,
          emailVerified: Boolean(outcome.challenge.email_verified_at),
          createdAt: outcome.challenge.created_at,
        },
      }
    },
  )

  // مرحله دوم ورود: رمز عبور + کد دومرحله‌ای برای عملیات حساس.
  app.post('/step-up', { config: ipLimitConfig(config.auth.twoFactorRateLimit) }, async (request) => {
    assertBrowserCsrf(request)
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })
    if (!request.sessionTokenHash) throw new HttpError(401, 'نشست معتبر نیست', { code: 'unauthorized' })

    const data = parseBody(
      z.object({ password: z.string().min(1).max(200), code: z.string().trim().min(6).max(20) }),
      request.body,
    )

    const { rows } = await query(
      'SELECT email, password_hash, totp_secret, totp_enabled_at FROM users WHERE id = $1',
      [request.authUser.id],
    )
    const user = rows[0]
    if (!user) throw new HttpError(401, 'حساب پیدا نشد', { code: 'unauthorized' })
    const throttle = await readLoginThrottle({ email: user.email })
    if (throttle.lockedUntil && new Date(throttle.lockedUntil).getTime() > Date.now()) {
      throw tooManyAttempts(retryAfterSeconds(throttle.lockedUntil))
    }
    if (!user.totp_secret || !user.totp_enabled_at) {
      throw new HttpError(409, 'ابتدا ورود دومرحله‌ای را فعال کنید', { code: 'setup_required' })
    }

    const passwordCheck = await verifyPassword(data.password, user.password_hash)
    if (!passwordCheck.ok) {
      const failure = await registerLoginFailure({ email: user.email }).catch(() => null)
      if (failure?.lockedUntil && new Date(failure.lockedUntil).getTime() > Date.now()) {
        throw tooManyAttempts(retryAfterSeconds(failure.lockedUntil))
      }
      throw new HttpError(401, 'رمز عبور درست نیست', { code: 'invalid_credentials' })
    }

    const txOutcome = await withTransaction(async (client) => {
      const runQuery = (text, params) => client.query(text, params)
      const { rows: lockedRows } = await runQuery(
        'SELECT email, status, totp_secret, totp_enabled_at FROM users WHERE id = $1 FOR UPDATE',
        [request.authUser.id],
      )
      const locked = lockedRows[0]
      if (!locked || locked.status !== 'active') throw new HttpError(401, 'حساب پیدا نشد', { code: 'unauthorized' })
      if (!locked.totp_secret || !locked.totp_enabled_at) {
        throw new HttpError(409, 'ابتدا ورود دومرحله‌ای را فعال کنید', { code: 'setup_required' })
      }

      const validCode = await consumeSecondFactor({
        userId: request.authUser.id,
        secret: locked.totp_secret,
        email: locked.email,
        code: data.code,
        runQuery,
      })
      if (!validCode) return { status: 'invalid_code', email: locked.email }

      const { rowCount } = await runQuery(
        `UPDATE user_sessions
            SET step_up_until = now() + make_interval(mins => $2::int)
          WHERE token_hash = $1 AND revoked_at IS NULL`,
        [request.sessionTokenHash, config.auth.stepUpMinutes],
      )
      if (!rowCount) throw new HttpError(401, 'نشست معتبر نیست', { code: 'unauthorized' })
      return { status: 'ok', email: locked.email }
    })

    if (txOutcome.status === 'invalid_code') {
      const failure = await registerLoginFailure({ email: txOutcome.email }).catch(() => null)
      if (failure?.lockedUntil && new Date(failure.lockedUntil).getTime() > Date.now()) {
        throw tooManyAttempts(retryAfterSeconds(failure.lockedUntil))
      }
      throw new HttpError(401, 'کد تأیید نادرست است', { code: 'invalid_code' })
    }
    await clearLoginThrottle({ email: txOutcome.email }).catch(() => {})

    return { ok: true, stepUpMinutes: config.auth.stepUpMinutes }
  })

  app.get('/me', async (request) => ({
    user: request.authUser ?? null,
    security: {
      twoFactorRequiredForStaff: config.auth.requirePrivilegedTwoFactor,
    },
  }))

  app.get('/2fa/status', async (request) => {
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })
    const { rows } = await query('SELECT totp_enabled_at FROM users WHERE id = $1', [request.authUser.id])
    return { enabled: Boolean(rows[0]?.totp_enabled_at) }
  })

  // ۲FA: تنظیم (secret + QR + ۱۰ کد بازیابی یک‌بارمصرف)
  app.post('/2fa/setup', { config: ipLimitConfig(config.auth.twoFactorRateLimit) }, async (request) => {
    assertBrowserCsrf(request)
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })

    return withTransaction(async (client) => {
      const runQuery = (text, params) => client.query(text, params)
      const { rows } = await runQuery('SELECT totp_enabled_at, status FROM users WHERE id = $1 FOR UPDATE', [
        request.authUser.id,
      ])
      if (!rows[0]) {
        throw new HttpError(404, 'حساب پیدا نشد', { code: 'not_found' })
      }
      if (rows[0].status !== 'active') {
        throw new HttpError(401, 'حساب غیرفعال است', { code: 'unauthorized' })
      }
      if (rows[0].totp_enabled_at) {
        throw new HttpError(409, 'ورود دومرحله‌ای برای این حساب فعال است', { code: 'already_enabled' })
      }

      const { secret, otpauthUrl, qrDataUrl, recoveryCodes } = await setupTwoFactor(request.authUser.id, { runQuery })
      await runQuery('DELETE FROM user_recovery_codes WHERE user_id = $1 AND used_at IS NULL', [request.authUser.id])
      for (const code of recoveryCodes) {
        await runQuery('INSERT INTO user_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [
          request.authUser.id,
          hashRecoveryCode(code),
        ])
      }
      return { secret, otpauthUrl, qrDataUrl, recoveryCodes }
    })
  })

  // ۲FA: فعال‌سازی با کد ۶ رقمی TOTP + چرخش نشست برای ابطال نشست‌های پیش از ۲FA
  app.post('/2fa/enable', { config: ipLimitConfig(config.auth.twoFactorRateLimit) }, async (request, reply) => {
    assertBrowserCsrf(request)
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })

    const data = parseBody(z.object({ code: z.string().trim().regex(/^\d{6}$/) }), request.body)
    const outcome = await withTransaction(async (client) => {
      const runQuery = (text, params) => client.query(text, params)
      const { rows } = await runQuery(
        'SELECT email, status, totp_secret, totp_enabled_at FROM users WHERE id = $1 FOR UPDATE',
        [request.authUser.id],
      )
      const user = rows[0]
      if (!user || user.status !== 'active') {
        throw new HttpError(401, 'حساب پیدا نشد', { code: 'unauthorized' })
      }
      const throttle = await readLoginThrottle({ email: user.email })
      if (throttle.lockedUntil && new Date(throttle.lockedUntil).getTime() > Date.now()) {
        throw tooManyAttempts(retryAfterSeconds(throttle.lockedUntil))
      }
      if (!user.totp_secret) {
        throw new HttpError(409, 'ابتدا تنظیمات ورود دومرحله‌ای را شروع کنید', { code: 'setup_required' })
      }
      if (user.totp_enabled_at) {
        throw new HttpError(409, 'ورود دومرحله‌ای از قبل فعال است', { code: 'already_enabled' })
      }

      const valid = verifyTotp(user.totp_secret, user.email, data.code)
      if (valid === null) return { status: 'invalid_code', email: user.email }

      await runQuery(
        `UPDATE users SET totp_enabled_at = now(), totp_last_step = NULL, updated_at = now() WHERE id = $1`,
        [request.authUser.id],
      )
      await runQuery('DELETE FROM two_factor_challenges WHERE user_id = $1', [request.authUser.id])
      await revokeAllSessions(request.authUser.id, { runQuery })
      const issued = await issueSession({
        userId: request.authUser.id,
        ip: request.ip,
        userAgent: request.headers['user-agent'],
        mfaVerified: true,
        runQuery,
      })
      return { status: 'ok', email: user.email, token: issued.token }
    })
    if (outcome.status === 'invalid_code') {
      const failure = await registerLoginFailure({ email: outcome.email }).catch(() => null)
      if (failure?.lockedUntil && new Date(failure.lockedUntil).getTime() > Date.now()) {
        throw tooManyAttempts(retryAfterSeconds(failure.lockedUntil))
      }
      throw new HttpError(401, 'کد تأیید نادرست است', { code: 'invalid_code' })
    }
    await clearLoginThrottle({ email: outcome.email }).catch(() => {})
    setSessionCookie(reply, outcome.token)
    return { ok: true }
  })

  // ۲FA: غیرفعال‌سازی با رمز عبور + کد دومرحله‌ای یا بازیابی
  app.post('/2fa/disable', { config: ipLimitConfig(config.auth.twoFactorRateLimit) }, async (request, reply) => {
    assertBrowserCsrf(request)
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })

    const data = parseBody(z.object({ password: z.string().min(1).max(200), code: z.string().trim().min(6).max(20) }), request.body)
    const { rows } = await query('SELECT email, password_hash, totp_secret FROM users WHERE id = $1', [request.authUser.id])
    const user = rows[0]
    if (!user) throw new HttpError(401, 'حساب پیدا نشد', { code: 'unauthorized' })
    const throttle = await readLoginThrottle({ email: user.email })
    if (throttle.lockedUntil && new Date(throttle.lockedUntil).getTime() > Date.now()) {
      throw tooManyAttempts(retryAfterSeconds(throttle.lockedUntil))
    }

    const passwordCheck = await verifyPassword(data.password, user.password_hash)
    if (!passwordCheck.ok) {
      const failure = await registerLoginFailure({ email: user.email }).catch(() => null)
      if (failure?.lockedUntil && new Date(failure.lockedUntil).getTime() > Date.now()) {
        throw tooManyAttempts(retryAfterSeconds(failure.lockedUntil))
      }
      throw new HttpError(401, 'رمز عبور درست نیست', { code: 'invalid_credentials' })
    }
    if (!user.totp_secret) {
      throw new HttpError(409, 'ابتدا ورود دومرحله‌ای را فعال کنید', { code: 'setup_required' })
    }

    const outcome = await withTransaction(async (client) => {
      const runQuery = (text, params) => client.query(text, params)
      const { rows: lockedRows } = await runQuery(
        'SELECT email, status, totp_secret FROM users WHERE id = $1 FOR UPDATE',
        [request.authUser.id],
      )
      const locked = lockedRows[0]
      if (!locked || locked.status !== 'active') throw new HttpError(401, 'حساب پیدا نشد', { code: 'unauthorized' })
      if (!locked.totp_secret) {
        throw new HttpError(409, 'ابتدا ورود دومرحله‌ای را فعال کنید', { code: 'setup_required' })
      }

      const validCode = await consumeSecondFactor({
        userId: request.authUser.id,
        secret: locked.totp_secret,
        email: locked.email,
        code: data.code,
        runQuery,
      })
      if (!validCode) return { status: 'invalid_code', email: locked.email }

      await runQuery(
        `UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL, updated_at = now() WHERE id = $1`,
        [request.authUser.id],
      )
      await runQuery('DELETE FROM user_recovery_codes WHERE user_id = $1', [request.authUser.id])
      await runQuery('DELETE FROM two_factor_challenges WHERE user_id = $1', [request.authUser.id])
      await revokeAllSessions(request.authUser.id, { runQuery })
      const issued = await issueSession({
        userId: request.authUser.id,
        ip: request.ip,
        userAgent: request.headers['user-agent'],
        mfaVerified: false,
        runQuery,
      })
      return { status: 'ok', email: locked.email, token: issued.token }
    })
    if (outcome.status === 'invalid_code') {
      const failure = await registerLoginFailure({ email: outcome.email }).catch(() => null)
      if (failure?.lockedUntil && new Date(failure.lockedUntil).getTime() > Date.now()) {
        throw tooManyAttempts(retryAfterSeconds(failure.lockedUntil))
      }
      throw new HttpError(401, 'کد تأیید نادرست است', { code: 'invalid_code' })
    }
    await clearLoginThrottle({ email: outcome.email }).catch(() => {})
    setSessionCookie(reply, outcome.token)
    return { ok: true }
  })

  // خروج از سیستم
  app.post('/logout', async (request, reply) => {
    assertBrowserCsrf(request)
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })
    await revokeSession(request.sessionTokenHash)
    reply.clearCookie(config.session.cookieName, { path: '/', httpOnly: true, sameSite: config.session.sameSite, secure: config.session.secureCookie })
    reply.clearCookie(CSRF_COOKIE, { path: '/', sameSite: 'lax', secure: config.session.secureCookie })
    return { ok: true }
  })
}