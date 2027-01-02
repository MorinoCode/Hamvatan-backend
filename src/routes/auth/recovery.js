import { z } from 'zod'
import { config } from '../../config.js'
import { query, withTransaction } from '../../db/pool.js'
import { consumeAccountToken, issueAccountToken } from '../../lib/accountTokens.js'
import { HttpError } from '../../lib/httpError.js'
import { clearLoginThrottle } from '../../lib/loginThrottle.js'
import { hashPassword } from '../../lib/password.js'
import { revokeAllSessions } from '../../lib/session.js'
import { emailField, passwordField } from '../../lib/validation.js'
import { assertBrowserCsrf, enqueueAccountEmail, ipLimitConfig, parseBody } from './helpers.js'

export function registerRecoveryRoutes(app) {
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
}
