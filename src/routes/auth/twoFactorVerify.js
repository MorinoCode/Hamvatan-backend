import { z } from 'zod'
import { config } from '../../config.js'
import { query, withTransaction } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import {
  clearLoginThrottle,
  progressiveDelayMs,
  readLoginThrottle,
  registerLoginFailure,
  retryAfterSeconds,
  sleep,
} from '../../lib/loginThrottle.js'
import { verifyPassword } from '../../lib/password.js'
import { issueSession, revokeAllSessions } from '../../lib/session.js'
import { hashToken } from '../../lib/twoFactor.js'
import {
  assertBrowserCsrf,
  consumeSecondFactor,
  ipLimitConfig,
  parseBody,
  setSessionCookie,
  toPublicUser,
  tooManyAttempts,
} from './helpers.js'

export function registerTwoFactorVerifyRoutes(app) {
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
                  u.email_verified_at, (u.password_hash IS NOT NULL) AS has_password, u.created_at
             FROM two_factor_challenges c
             JOIN users u ON u.id = c.user_id
            WHERE c.token_hash = $1 AND c.consumed_at IS NULL AND c.expires_at > now()
            FOR UPDATE OF c, u`,
          [hashToken(data.challengeToken)],
        )
        const challenge = rows[0]
        if (
          !challenge ||
          challenge.attempts >= 5 ||
          challenge.status !== 'active' ||
          !challenge.totp_enabled_at
        ) {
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
        await runQuery(`UPDATE users SET last_login_at = now(), updated_at = now() WHERE id = $1`, [
          challenge.user_id,
        ])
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
        if (failure?.failures) {
          await sleep(progressiveDelayMs({ failures: failure.failures }))
        }
        throw new HttpError(401, 'کد ورود نادرست است', {
          code: 'invalid_code',
          fields: { code: 'کد را بررسی کنید', attemptsLeft: String(outcome.attemptsLeft) },
        })
      }

      await clearLoginThrottle({ email: outcome.challenge.email }).catch(() => {})
      setSessionCookie(reply, outcome.token)

      return {
        user: toPublicUser({
          id: outcome.challenge.user_id,
          email: outcome.challenge.email,
          display_name: outcome.challenge.display_name,
          role: outcome.challenge.role,
          email_verified_at: outcome.challenge.email_verified_at,
          has_password: outcome.challenge.has_password,
          created_at: outcome.challenge.created_at,
        }),
      }
    },
  )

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
    if (!user.password_hash) {
      throw new HttpError(403, 'این عملیات نیازمند حساب دارای رمز عبور است', {
        code: 'password_required',
      })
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
}
