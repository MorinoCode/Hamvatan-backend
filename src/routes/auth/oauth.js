import { z } from 'zod'
import { config } from '../../config.js'
import { withTransaction } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { clearLoginThrottle, readLoginThrottle, retryAfterSeconds } from '../../lib/loginThrottle.js'
import { issueSession, revokeAllSessions } from '../../lib/session.js'
import { verifySocialIdToken } from '../../lib/socialAuth.js'
import { createChallengeToken, hashToken } from '../../lib/twoFactor.js'
import {
  PUBLIC_USER_COLUMNS,
  ipLimitConfig,
  parseBody,
  setSessionCookie,
  toPublicUser,
  tooManyAttempts,
} from './helpers.js'

const oauthBodySchema = z.object({
  idToken: z.string({ error: 'توکن احراز هویت لازم است' }).min(20).max(8192),
  nonce: z.string().max(256).optional(),
  user: z
    .object({
      firstName: z.string().max(60).optional(),
      lastName: z.string().max(60).optional(),
    })
    .optional(),
})

export function registerOAuthRoutes(app) {
  app.get('/providers', async () => ({
    google: {
      enabled: config.auth.oauth.google.clientIds.length > 0,
      clientId: config.auth.oauth.google.clientId || config.auth.oauth.google.clientIds[0] || '',
    },
    apple: {
      enabled: config.auth.oauth.apple.clientIds.length > 0,
      clientId: config.auth.oauth.apple.clientId || config.auth.oauth.apple.clientIds[0] || '',
      redirectUri: config.auth.oauth.apple.redirectUri,
    },
  }))

  async function handleSocialAuth(provider, request, reply) {
    const body = parseBody(oauthBodySchema, request.body)
    const fallbackName = [body.user?.firstName, body.user?.lastName].filter(Boolean).join(' ').trim()
    const allowedAudiences =
      provider === 'google'
        ? config.auth.oauth.google.clientIds
        : config.auth.oauth.apple.clientIds

    const identity = await verifySocialIdToken({
      provider,
      idToken: body.idToken,
      allowedAudiences,
      rawNonce: body.nonce,
      fallbackName,
    })

    if (identity.email) {
      const throttle = await readLoginThrottle({ email: identity.email })
      if (throttle.lockedUntil && new Date(throttle.lockedUntil).getTime() > Date.now()) {
        throw tooManyAttempts(retryAfterSeconds(throttle.lockedUntil))
      }
    }

    const result = await withTransaction(async (client) => {
      const runQuery = (text, params) => client.query(text, params)

      const { rows: linkedRows } = await runQuery(
        `SELECT u.id, u.email, u.display_name, u.role, u.status, u.email_verified_at,
                u.totp_enabled_at, (u.password_hash IS NOT NULL) AS has_password, u.created_at
           FROM user_identities ui
           JOIN users u ON u.id = ui.user_id
          WHERE ui.provider = $1 AND ui.provider_user_id = $2
          FOR UPDATE OF u`,
        [identity.provider, identity.sub],
      )

      let account = linkedRows[0] ?? null
      let created = false

      if (account) {
        if (account.status !== 'active') {
          throw new HttpError(403, 'این حساب کاربری غیرفعال است', { code: 'account_inactive' })
        }
        await runQuery(
          `UPDATE user_identities
              SET last_login_at = now(),
                  provider_email = COALESCE($3, provider_email)
            WHERE provider = $1 AND provider_user_id = $2`,
          [identity.provider, identity.sub, identity.email],
        )
      } else {
        if (!identity.email) {
          throw new HttpError(422, 'برای ساخت حساب جدید، دسترسی به ایمیل لازم است', {
            code: 'oauth_email_required',
          })
        }

        const { rows: existingRows } = await runQuery(
          `SELECT id, email, display_name, role, status, email_verified_at,
                  totp_enabled_at, (password_hash IS NOT NULL) AS has_password, created_at
             FROM users
            WHERE email = $1
            FOR UPDATE`,
          [identity.email],
        )

        if (existingRows[0]) {
          const existing = existingRows[0]
          if (existing.status !== 'active') {
            throw new HttpError(403, 'این حساب کاربری غیرفعال است', { code: 'account_inactive' })
          }
          if (!identity.emailVerified) {
            throw new HttpError(409, 'این ایمیل قبلاً ثبت شده است؛ با رمز عبور وارد شوید', {
              code: 'oauth_link_unverified',
            })
          }
          if (existing.role !== 'member') {
            throw new HttpError(403, 'ورود به حساب‌های مدیریتی فقط با رمز عبور مجاز است', {
              code: 'oauth_staff_blocked',
            })
          }

          // جلوگیری از Pre-Account Takeover: اگر حساب قبلی هرگز ایمیلش تأیید نشده
          // باشد، رمز عبور و ۲FA ازپیش‌ثبت‌شده پاک می‌شوند تا مهاجم دسترسی نماند.
          if (!existing.email_verified_at) {
            await runQuery(
              `UPDATE users
                  SET password_hash = NULL,
                      totp_secret = NULL,
                      totp_enabled_at = NULL,
                      totp_last_step = NULL,
                      updated_at = now()
                WHERE id = $1`,
              [existing.id],
            )
            await runQuery('DELETE FROM user_recovery_codes WHERE user_id = $1', [existing.id])
            await runQuery('DELETE FROM two_factor_challenges WHERE user_id = $1', [existing.id])
            existing.totp_enabled_at = null
            existing.has_password = false
          }

          await runQuery(
            `INSERT INTO user_identities (user_id, provider, provider_user_id, provider_email)
             VALUES ($1, $2, $3, $4)`,
            [existing.id, identity.provider, identity.sub, identity.email],
          )
          account = existing
        } else {
          const { rows: inserted } = await runQuery(
            `INSERT INTO users (email, display_name, password_hash, email_verified_at)
             VALUES ($1, $2, NULL, CASE WHEN $3 THEN now() ELSE NULL END)
             RETURNING id, email, display_name, role, status, email_verified_at,
                       totp_enabled_at, (password_hash IS NOT NULL) AS has_password, created_at`,
            [identity.email, identity.displayName, identity.emailVerified],
          )
          account = inserted[0]
          created = true
          await runQuery(
            `INSERT INTO user_identities (user_id, provider, provider_user_id, provider_email)
             VALUES ($1, $2, $3, $4)`,
            [account.id, identity.provider, identity.sub, identity.email],
          )
        }
      }

      if (account.totp_enabled_at) {
        const challengeToken = createChallengeToken()
        await runQuery('DELETE FROM two_factor_challenges WHERE user_id = $1', [account.id])
        await runQuery(
          `INSERT INTO two_factor_challenges (user_id, token_hash, expires_at)
           VALUES ($1, $2, now() + interval '5 minutes')`,
          [account.id, hashToken(challengeToken)],
        )
        return { requires2fa: true, challengeToken, expiresIn: 300, email: account.email }
      }

      const { rows: updatedRows } = await runQuery(
        `UPDATE users
            SET last_login_at = now(),
                email_verified_at = CASE WHEN $2 THEN COALESCE(email_verified_at, now()) ELSE email_verified_at END,
                updated_at = now()
          WHERE id = $1
          RETURNING ${PUBLIC_USER_COLUMNS}`,
        [account.id, identity.emailVerified],
      )
      await revokeAllSessions(account.id, { runQuery })
      const { token } = await issueSession({
        userId: account.id,
        ip: request.ip,
        userAgent: request.headers['user-agent'],
        mfaVerified: false,
        runQuery,
      })
      return { user: updatedRows[0], token, created, email: account.email }
    })

    if (result.requires2fa) {
      return reply.code(202).send({
        requires2fa: true,
        challengeToken: result.challengeToken,
        expiresIn: result.expiresIn,
      })
    }

    await clearLoginThrottle({ email: result.email }).catch(() => {})
    setSessionCookie(reply, result.token)
    return reply.code(result.created ? 201 : 200).send({ user: toPublicUser(result.user) })
  }

  app.post(
    '/oauth/google',
    { config: ipLimitConfig(config.auth.loginRateLimit) },
    (request, reply) => handleSocialAuth('google', request, reply),
  )

  app.post(
    '/oauth/apple',
    { config: ipLimitConfig(config.auth.loginRateLimit) },
    (request, reply) => handleSocialAuth('apple', request, reply),
  )
}
