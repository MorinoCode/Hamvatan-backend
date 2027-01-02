import { z } from 'zod'
import { config } from '../../config.js'
import { query, withTransaction } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import {
  clearLoginThrottle,
  readLoginThrottle,
  registerLoginFailure,
  retryAfterSeconds,
} from '../../lib/loginThrottle.js'
import { verifyPassword } from '../../lib/password.js'
import { issueSession, revokeAllSessions } from '../../lib/session.js'
import { hashRecoveryCode, verifyTotp } from '../../lib/twoFactor.js'
import {
  assertBrowserCsrf,
  consumeSecondFactor,
  ipLimitConfig,
  parseBody,
  setSessionCookie,
  setupTwoFactor,
  tooManyAttempts,
} from './helpers.js'
import { registerTwoFactorVerifyRoutes } from './twoFactorVerify.js'

export function registerTwoFactorRoutes(app) {
  registerTwoFactorVerifyRoutes(app)

  app.get('/2fa/status', async (request) => {
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })
    const { rows } = await query('SELECT totp_enabled_at FROM users WHERE id = $1', [request.authUser.id])
    return { enabled: Boolean(rows[0]?.totp_enabled_at) }
  })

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
      await runQuery(
        `INSERT INTO user_recovery_codes (user_id, code_hash)
         SELECT $1, code_hash FROM unnest($2::text[]) AS code_hash`,
        [request.authUser.id, recoveryCodes.map((code) => hashRecoveryCode(code))],
      )
      return { secret, otpauthUrl, qrDataUrl, recoveryCodes }
    })
  })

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
        `UPDATE users SET totp_enabled_at = now(), totp_last_step = $2, updated_at = now() WHERE id = $1`,
        [request.authUser.id, valid],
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

  // غیرفعال‌سازی ۲FA: برای حساب دارای رمز عبور، رمز + کد لازم است؛
  // برای حساب OAuth بدون رمز (`password_hash IS NULL`)، کد معتبر TOTP/بازیابی کافی است.
  app.post('/2fa/disable', { config: ipLimitConfig(config.auth.twoFactorRateLimit) }, async (request, reply) => {
    assertBrowserCsrf(request)
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })

    const data = parseBody(
      z.object({ password: z.string().max(200).optional(), code: z.string().trim().min(6).max(20) }),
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

    if (user.password_hash) {
      if (!data.password) {
        throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', {
          code: 'validation_failed',
          fields: { password: 'رمز عبور را وارد کنید' },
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
    }
    if (!user.totp_secret || !user.totp_enabled_at) {
      throw new HttpError(409, 'ابتدا ورود دومرحله‌ای را فعال کنید', { code: 'setup_required' })
    }

    const outcome = await withTransaction(async (client) => {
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
}
