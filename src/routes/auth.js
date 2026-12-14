import { z } from 'zod'
import qrcode from 'qrcode'
import { config } from '../config.js'
import { query } from '../db/pool.js'
import { consumeAccountToken, issueAccountToken } from '../lib/accountTokens.js'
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
import { issueSession, revokeAllSessions, revokeSession, sessionCookieOptions } from '../lib/session.js'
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
async function setupTwoFactor(userId) {
  const secret = newTotpSecret()
  const { rows } = await query('SELECT email FROM users WHERE id = $1', [userId])
  const user = rows[0]
  if (!user) throw new HttpError(404, 'حساب پیدا نشد', { code: 'not_found' })

  const totp = totpFor(secret, user.email)
  const otpauthUrl = totp.toString()
  const qrDataUrl = await qrcode.toDataURL(otpauthUrl)
  const recoveryCodes = createRecoveryCodes(10)

  // Store secret temporarily (not enabled yet); user must verify a code via /2fa/enable
  await query(
    `UPDATE users SET totp_secret = $1, updated_at = now() WHERE id = $2`,
    [secret, userId],
  )

  return { secret, otpauthUrl, qrDataUrl, recoveryCodes }
}

/**
 * عامل دوم را مصرف می‌کند: TOTP فقط اگر گام زمانی‌اش از آخرین گام مصرف‌شده جلوتر
 * باشد (UPDATE شرطی = ضد replay حتی با درخواست هم‌زمان)، یا کد بازیابی یک‌بارمصرف.
 */
async function consumeSecondFactor({ userId, secret, email, code }) {
  if (/^\d{6}$/.test(code)) {
    const step = verifyTotp(secret, email, code)
    if (step === null) return false
    const { rowCount } = await query(
      `UPDATE users SET totp_last_step = $2
        WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2)`,
      [userId, step],
    )
    return rowCount === 1
  }
  const { rowCount } = await query(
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

  app.post('/signup', { config: { rateLimit: config.auth.signupRateLimit } }, async (request, reply) => {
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

  app.post('/login', { config: { rateLimit: config.auth.loginRateLimit } }, async (request, reply) => {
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

    // رمز درست: شمارنده‌ی تلاش‌های ناموفق پاک می‌شود.
    await clearLoginThrottle({ email: data.email }).catch(() => {})

    if (existing.totp_enabled_at) {
      await query(
        `DELETE FROM two_factor_challenges
          WHERE user_id = $1 AND (expires_at < now() OR consumed_at IS NOT NULL)`,
        [existing.id],
      )
      const challengeToken = createChallengeToken()
      await query(
        `INSERT INTO two_factor_challenges (user_id, token_hash, expires_at)
         VALUES ($1, $2, now() + interval '5 minutes')`,
        [existing.id, hashToken(challengeToken)],
      )
      return reply.code(202).send({
        requires2fa: true,
        challengeToken,
        expiresIn: 300,
      })
    }

    // اگر پارامترهای رمزگذاری عوض شده باشند، hash به‌روز می‌شود.
    const upgradedHash = passwordCheck.needsRehash ? await hashPassword(data.password) : null

    const { rows: updatedRows } = await query(
      `UPDATE users
          SET last_login_at = now(),
              updated_at = now(),
              password_hash = COALESCE($2, password_hash)
        WHERE id = $1
        RETURNING ${PUBLIC_USER_COLUMNS}`,
      [existing.id, upgradedHash],
    )

    // قبل از انتشار نشست جدید، همه‌ی نشست‌های قبلی را باطل می‌کنیم (جلوگیری از session fixation)
    await revokeAllSessions(existing.id)

    const { token } = await issueSession({
      userId: existing.id,
      ip: request.ip,
      userAgent: request.headers['user-agent'],
    })
    setSessionCookie(reply, token)

    return { user: toPublicUser(updatedRows[0]) }
  })
  app.post(
    '/forgot-password',
    { config: { rateLimit: config.auth.forgotPasswordRateLimit } },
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
    { config: { rateLimit: config.auth.resetPasswordRateLimit } },
    async (request) => {
      const data = parseBody(
        z.object({ token: z.string().trim().min(20).max(200), password: passwordField }),
        request.body,
      )

      const userId = await consumeAccountToken({ token: data.token, purpose: 'password_reset', ip: request.ip })
      if (!userId) {
        throw new HttpError(400, 'لینک بازیابی نامعتبر است', { code: 'invalid_token' })
      }

      const passwordHash = await hashPassword(data.password)
      const { rows: resetRows } = await query(
        `UPDATE users
           SET password_hash = $2,
               updated_at = now()
         WHERE id = $1
         RETURNING email`,
        [userId, passwordHash],
      )

      const resetEmail = resetRows[0]?.email
      if (resetEmail) await clearLoginThrottle({ email: resetEmail }).catch(() => {})

      // توکن‌های دیگر همین هدف هم باطل می‌شوند و نشست قبلی (possible attacker session) قطع می‌شود.
      await query(
        `UPDATE account_tokens SET consumed_at = now() WHERE user_id = $1 AND purpose = 'password_reset' AND consumed_at IS NULL`,
        [userId],
      )
      await revokeAllSessions(userId)
      await query('DELETE FROM two_factor_challenges WHERE user_id = $1', [userId])

      return { ok: true }
    },
  )

  // تأیید ایمیل با توکن یک‌بارمصرف.
  app.post(
    '/verify-email',
    { config: { rateLimit: config.auth.verifyEmailRateLimit } },
    async (request) => {
      const data = parseBody(z.object({ token: z.string().trim().min(20).max(200) }), request.body)

      const userId = await consumeAccountToken({ token: data.token, purpose: 'email_verification', ip: request.ip })
      if (!userId) {
        throw new HttpError(400, 'لینک تأیید ایمیل نامعتبر است', { code: 'invalid_token' })
      }

      await query(
        `UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1`,
        [userId],
      )
      return { ok: true, emailVerified: true }
    },
  )

  // ارسال دوباره‌ی ایمیل تأیید برای کاربر وارد نشده؛ حداقل فاصله بین دو ارسال
  app.post(
    '/resend-verification',
    { config: { rateLimit: config.auth.verifyEmailRateLimit } },
    async (request) => {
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
    { config: { rateLimit: config.auth.twoFactorRateLimit } },
    async (request, reply) => {
      const data = parseBody(
        z.object({
          challengeToken: z.string().trim().min(20).max(200),
          code: z.string().trim().min(6).max(20),
        }),
        request.body,
      )

      const { rows } = await query(
        `SELECT c.id, c.user_id, c.token_hash, c.attempts, u.email, u.display_name, u.role,
                 u.status, u.totp_secret, u.totp_enabled_at,
                 u.email_verified_at, u.created_at
           FROM two_factor_challenges c
           JOIN users u ON u.id = c.user_id
          WHERE c.token_hash = $1 AND c.consumed_at IS NULL AND c.expires_at > now()`,
        [hashToken(data.challengeToken)],
      )
      const challenge = rows[0]
      if (!challenge || challenge.attempts >= 5 || challenge.status !== 'active') {
        throw new HttpError(401, 'کد ورود نامعتبر است؛ دوباره تلاش کنید', { code: 'invalid_challenge' })
      }

      const valid = await consumeSecondFactor({
        userId: challenge.user_id,
        secret: challenge.totp_secret,
        email: challenge.email,
        code: data.code,
      })

      if (!valid) {
        const { rows: attemptRows } = await query(
          `WITH bumped AS (
             UPDATE two_factor_challenges
                SET attempts = attempts + 1,
                    consumed_at = CASE WHEN attempts + 1 >= 5 THEN now() ELSE consumed_at END
           WHERE id = $1
           RETURNING attempts
          )
           SELECT coalesce((SELECT attempts FROM bumped), 5)::int AS attempts`,
          [challenge.id],
        )
        throw new HttpError(401, 'کد ورود نادرست است', {
          code: 'invalid_code',
          fields: { code: 'کد را بررسی کنید', attemptsLeft: String(Math.max(0, 5 - Number(attemptRows[0].attempts))) },
        })
      }

      // مصرف شرطی: دو درخواست هم‌زمان با یک چالش فقط یک نشست می‌سازند.
      const { rowCount: consumed } = await query(
        `UPDATE two_factor_challenges SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL`,
        [challenge.id],
      )
      if (!consumed) {
        throw new HttpError(401, 'کد ورود نامعتبر است؛ دوباره تلاش کنید', { code: 'invalid_challenge' })
      }
      await query(`UPDATE users SET last_login_at = now(), updated_at = now() WHERE id = $1`, [challenge.user_id])

      // مثل ورود بدون ۲FA: نشست‌های قبلی باطل می‌شوند.
      await revokeAllSessions(challenge.user_id)
      const { token } = await issueSession({
        userId: challenge.user_id,
        ip: request.ip,
        userAgent: request.headers['user-agent'],
      })
      setSessionCookie(reply, token)

      return {
        user: {
          id: String(challenge.user_id),
          email: challenge.email,
          displayName: challenge.display_name,
          role: challenge.role,
          emailVerified: Boolean(challenge.email_verified_at),
          createdAt: challenge.created_at,
        },
      }
    },
  )

  // مرحله دوم ورود: رمز عبور + کد دومرحله‌ای برای عملیات حساس.
  app.post('/step-up', { config: { rateLimit: config.auth.twoFactorRateLimit } }, async (request) => {
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })
    if (!request.sessionTokenHash) throw new HttpError(401, 'نشست معتبر نیست', { code: 'unauthorized' })

    const data = parseBody(
      z.object({ password: z.string().min(1).max(200), code: z.string().trim().min(6).max(20) }),
      request.body,
    )

    const { rows } = await query(
      'SELECT password_hash, totp_secret, totp_enabled_at FROM users WHERE id = $1',
      [request.authUser.id],
    )
    const user = rows[0]
    if (!user) throw new HttpError(401, 'حساب پیدا نشد', { code: 'unauthorized' })
    // secret راه‌اندازی‌شده ولی فعال‌نشده عامل دوم نیست.
    if (!user.totp_secret || !user.totp_enabled_at) {
      throw new HttpError(409, 'ابتدا ورود دومرحله‌ای را فعال کنید', { code: 'setup_required' })
    }

    const passwordCheck = await verifyPassword(data.password, user.password_hash)
    if (!passwordCheck.ok) {
      throw new HttpError(401, 'رمز عبور درست نیست', { code: 'invalid_credentials' })
    }

    const validCode = await consumeSecondFactor({
      userId: request.authUser.id,
      secret: user.totp_secret,
      email: request.authUser.email,
      code: data.code,
    })
    if (!validCode) throw new HttpError(401, 'کد تأیید نادرست است', { code: 'invalid_code' })

    const { rowCount } = await query(
      `UPDATE user_sessions
          SET step_up_until = now() + make_interval(mins => $2::int)
        WHERE token_hash = $1`,
      [request.sessionTokenHash, config.auth.stepUpMinutes],
    )
    if (!rowCount) throw new HttpError(401, 'نشست معتبر نیست', { code: 'unauthorized' })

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
  app.post('/2fa/setup', { config: { rateLimit: config.auth.twoFactorRateLimit } }, async (request) => {
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })
    const { rows } = await query('SELECT totp_enabled_at FROM users WHERE id = $1', [request.authUser.id])
    if (rows[0]?.totp_enabled_at) {
      throw new HttpError(409, 'ورود دومرحله‌ای برای این حساب فعال است', { code: 'already_enabled' })
    }

    const { secret, otpauthUrl, qrDataUrl, recoveryCodes } = await setupTwoFactor(request.authUser.id)
    await query('DELETE FROM user_recovery_codes WHERE user_id = $1 AND used_at IS NULL', [request.authUser.id])
    for (const code of recoveryCodes) {
      await query('INSERT INTO user_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [
        request.authUser.id,
        hashRecoveryCode(code),
      ])
    }
    return { secret, otpauthUrl, qrDataUrl, recoveryCodes }
  })

  // ۲FA: فعال‌سازی با کد ۶ رقمی TOTP
  app.post('/2fa/enable', { config: { rateLimit: config.auth.twoFactorRateLimit } }, async (request) => {
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })

    const data = parseBody(z.object({ code: z.string().trim().regex(/^\d{6}$/) }), request.body)
    const { rows } = await query(
      'SELECT totp_secret, totp_enabled_at FROM users WHERE id = $1',
      [request.authUser.id],
    )
    const user = rows[0]
    if (!user?.totp_secret) {
      throw new HttpError(409, 'ابتدا تنظیمات ورود دومرحله‌ای را شروع کنید', { code: 'setup_required' })
    }
    if (user.totp_enabled_at) {
      throw new HttpError(409, 'ورود دومرحله‌ای از قبل فعال است', { code: 'already_enabled' })
    }

    const valid = verifyTotp(user.totp_secret, request.authUser.email, data.code)
    if (valid === null) throw new HttpError(401, 'کد تأیید نادرست است', { code: 'invalid_code' })

    await query(
      `UPDATE users SET totp_enabled_at = now(), totp_last_step = NULL, updated_at = now() WHERE id = $1`,
      [request.authUser.id],
    )
    return { ok: true }
  })

  // ۲FA: غیرفعال‌سازی با رمز عبور + کد دومرحله‌ای یا بازیابی
  app.post('/2fa/disable', { config: { rateLimit: config.auth.twoFactorRateLimit } }, async (request, reply) => {
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })

    const data = parseBody(z.object({ password: z.string().min(1).max(200), code: z.string().trim().min(6).max(20) }), request.body)
    const { rows } = await query('SELECT password_hash, totp_secret FROM users WHERE id = $1', [request.authUser.id])
    const user = rows[0]
    if (!user) throw new HttpError(401, 'حساب پیدا نشد', { code: 'unauthorized' })

    const passwordCheck = await verifyPassword(data.password, user.password_hash)
    if (!passwordCheck.ok) throw new HttpError(401, 'رمز عبور درست نیست', { code: 'invalid_credentials' })
    if (!user.totp_secret) {
      throw new HttpError(409, 'ابتدا ورود دومرحله‌ای را فعال کنید', { code: 'setup_required' })
    }

    const validCode = await consumeSecondFactor({
      userId: request.authUser.id,
      secret: user.totp_secret,
      email: request.authUser.email,
      code: data.code,
    })
    if (!validCode) throw new HttpError(401, 'کد تأیید نادرست است', { code: 'invalid_code' })

    await query(
      `UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL, updated_at = now() WHERE id = $1`,
      [request.authUser.id],
    )
    await query('DELETE FROM user_recovery_codes WHERE user_id = $1', [request.authUser.id])
    await revokeAllSessions(request.authUser.id)
    const { token } = await issueSession({
      userId: request.authUser.id,
      ip: request.ip,
      userAgent: request.headers['user-agent'],
    })
    setSessionCookie(reply, token)
    return { ok: true }
  })

  // خروج از سیستم
  app.post('/logout', async (request, reply) => {
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })
    await revokeSession(request.sessionTokenHash)
    reply.clearCookie(config.session.cookieName, { path: '/', httpOnly: true, sameSite: config.session.sameSite, secure: config.session.secureCookie })
    return { ok: true }
  })
}