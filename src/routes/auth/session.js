import { config } from '../../config.js'
import { query, withTransaction } from '../../db/pool.js'
import { issueAccountToken } from '../../lib/accountTokens.js'
import { HttpError } from '../../lib/httpError.js'
import {
  clearLoginThrottle,
  progressiveDelayMs,
  readLoginThrottle,
  registerLoginFailure,
  retryAfterSeconds,
  sleep,
} from '../../lib/loginThrottle.js'
import { dummyHashPromise, hashPassword, verifyPassword } from '../../lib/password.js'
import { issueSession, pruneExcessSessions, revokeSession } from '../../lib/session.js'
import { deriveDisplayName } from '../../lib/socialAuth.js'
import { createChallengeToken, hashToken } from '../../lib/twoFactor.js'
import { loginSchema, signupSchema } from '../../lib/validation.js'
import {
  LOGIN_FAILED_MESSAGE,
  PUBLIC_USER_COLUMNS,
  assertBrowserCsrf,
  clearAuthCookies,
  enqueueAccountEmail,
  ipLimitConfig,
  parseBody,
  setSessionCookie,
  toPublicUser,
  tooManyAttempts,
} from './helpers.js'

export function registerSessionRoutes(app) {
  app.post('/signup', { config: ipLimitConfig(config.auth.signupRateLimit) }, async (request, reply) => {
    const data = parseBody(signupSchema, request.body)
    const displayName = deriveDisplayName({ candidate: data.displayName, email: data.email })
    const passwordHash = await hashPassword(data.password)

    let user
    try {
      const { rows } = await query(
        `INSERT INTO users (email, display_name, password_hash)
         VALUES ($1, $2, $3)
         RETURNING ${PUBLIC_USER_COLUMNS}`,
        [data.email, displayName, passwordHash],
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

    await clearLoginThrottle({ email: data.email }).catch(() => {})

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

    const storedHash = existing?.password_hash ?? (await dummyHashPromise)
    const passwordCheck = await verifyPassword(data.password, storedHash)

    if (!existing || !passwordCheck.ok || existing.status !== 'active') {
      const outcome = await registerLoginFailure({ email: data.email })
      await sleep(progressiveDelayMs({ failures: outcome.failures }))
      if (outcome.lockedUntil) throw tooManyAttempts(retryAfterSeconds(outcome.lockedUntil))
      throw new HttpError(401, LOGIN_FAILED_MESSAGE, { code: 'invalid_credentials' })
    }

    if (existing.totp_enabled_at) {
      const challengeToken = createChallengeToken()
      await withTransaction(async (client) => {
        const runQuery = (text, params) => client.query(text, params)
        await runQuery('SELECT id FROM users WHERE id = $1 FOR UPDATE', [existing.id])
        await runQuery('DELETE FROM two_factor_challenges WHERE user_id = $1', [existing.id])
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

    await clearLoginThrottle({ email: data.email }).catch(() => {})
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
      const { token } = await issueSession({
        userId: existing.id,
        ip: request.ip,
        userAgent: request.headers['user-agent'],
        mfaVerified: false,
        runQuery,
      })
      await pruneExcessSessions(existing.id, 10, { runQuery })
      return { user: updatedRows[0], token }
    })
    setSessionCookie(reply, issued.token)

    return { user: toPublicUser(issued.user) }
  })

  app.get('/me', async (request) => ({
    user: request.authUser ?? null,
    security: {
      twoFactorRequiredForStaff: config.auth.requirePrivilegedTwoFactor,
    },
  }))

  app.post('/logout', async (request, reply) => {
    assertBrowserCsrf(request)
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })
    await revokeSession(request.sessionTokenHash)
    clearAuthCookies(reply)
    return { ok: true }
  })
}
