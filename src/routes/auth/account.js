import { z } from 'zod'
import { config } from '../../config.js'
import { query, withTransaction } from '../../db/pool.js'
import { recordAudit } from '../../lib/audit.js'
import { HttpError } from '../../lib/httpError.js'
import {
  clearLoginThrottle,
  readLoginThrottle,
  registerLoginFailure,
  retryAfterSeconds,
} from '../../lib/loginThrottle.js'
import { hashPassword, verifyPassword } from '../../lib/password.js'
import { sanitizePlainText } from '../../lib/sanitize.js'
import { revokeAllSessions, revokeOtherSessions } from '../../lib/session.js'
import { passwordField } from '../../lib/validation.js'
import { registerAccountExportRoute } from './accountExport.js'
import {
  PUBLIC_USER_COLUMNS,
  assertBrowserCsrf,
  clearAuthCookies,
  consumeSecondFactor,
  ipLimitConfig,
  parseBody,
  toPublicUser,
  tooManyAttempts,
} from './helpers.js'

const profilePatchSchema = z.object({
  displayName: z
    .string()
    .transform((value) => sanitizePlainText(value))
    .refine((value) => value.length >= 2, 'نام نمایشی باید حداقل ۲ نویسه باشد')
    .refine((value) => value.length <= 120, 'نام نمایشی حداکثر ۱۲۰ نویسه است'),
})

const changePasswordSchema = z.object({
  currentPassword: z.string().max(200).optional(),
  newPassword: passwordField,
  code: z.string().trim().min(6).max(20).optional(),
})

const logoutAllSchema = z.object({
  keepCurrent: z.boolean().optional().default(true),
})

export function registerAccountRoutes(app) {
  registerAccountExportRoute(app)

  app.patch('/profile', { config: ipLimitConfig(config.auth.twoFactorRateLimit) }, async (request) => {
    assertBrowserCsrf(request)
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })

    const data = parseBody(profilePatchSchema, request.body)
    const { rows } = await query(
      `UPDATE users
          SET display_name = $2,
              updated_at = now()
        WHERE id = $1 AND status = 'active'
        RETURNING ${PUBLIC_USER_COLUMNS}`,
      [request.authUser.id, data.displayName],
    )
    const updated = rows[0]
    if (!updated) throw new HttpError(401, 'حساب پیدا نشد', { code: 'unauthorized' })

    await recordAudit({
      request,
      action: 'account.profile_update',
      entityType: 'user',
      entityId: String(updated.id),
      before: { displayName: request.authUser.displayName },
      after: { displayName: updated.display_name },
    })

    return { user: toPublicUser(updated) }
  })

  app.post('/change-password', { config: ipLimitConfig(config.auth.twoFactorRateLimit) }, async (request) => {
    assertBrowserCsrf(request)
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })

    const data = parseBody(changePasswordSchema, request.body)
    const { rows } = await query(
      'SELECT id, email, status, password_hash, totp_secret, totp_enabled_at FROM users WHERE id = $1',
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

    if (user.password_hash) {
      if (!data.currentPassword) {
        throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', {
          code: 'validation_failed',
          fields: { currentPassword: 'رمز عبور فعلی را وارد کنید' },
        })
      }
      if (data.currentPassword === data.newPassword) {
        throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', {
          code: 'validation_failed',
          fields: { newPassword: 'رمز عبور جدید باید با رمز فعلی متفاوت باشد' },
        })
      }
      const passwordCheck = await verifyPassword(data.currentPassword, user.password_hash)
      if (!passwordCheck.ok) {
        const failure = await registerLoginFailure({ email: user.email }).catch(() => null)
        if (failure?.lockedUntil && new Date(failure.lockedUntil).getTime() > Date.now()) {
          throw tooManyAttempts(retryAfterSeconds(failure.lockedUntil))
        }
        throw new HttpError(401, 'رمز عبور فعلی درست نیست', { code: 'invalid_credentials' })
      }
    }

    const nextHash = await hashPassword(data.newPassword)
    const outcome = await withTransaction(async (client) => {
      const runQuery = (text, params) => client.query(text, params)
      const { rows: lockedRows } = await runQuery(
        'SELECT id, email, status, totp_secret, totp_enabled_at FROM users WHERE id = $1 FOR UPDATE',
        [user.id],
      )
      const locked = lockedRows[0]
      if (!locked || locked.status !== 'active') {
        throw new HttpError(401, 'حساب پیدا نشد', { code: 'unauthorized' })
      }
      if (locked.totp_enabled_at && locked.totp_secret) {
        if (!data.code) {
          throw new HttpError(422, 'کد تأیید دو مرحله‌ای لازم است', {
            code: 'two_factor_required',
            fields: { code: 'کد ۶ رقمی یا کد بازیابی را وارد کنید' },
          })
        }
        const validCode = await consumeSecondFactor({
          userId: locked.id,
          secret: locked.totp_secret,
          email: locked.email,
          code: data.code,
          runQuery,
        })
        if (!validCode) return { status: 'invalid_code' }
      }

      const { rows: updatedRows } = await runQuery(
        `UPDATE users
            SET password_hash = $2,
                updated_at = now()
          WHERE id = $1 AND status = 'active'
          RETURNING ${PUBLIC_USER_COLUMNS}`,
        [user.id, nextHash],
      )
      const updated = updatedRows[0]
      if (!updated) throw new HttpError(401, 'حساب پیدا نشد', { code: 'unauthorized' })

      const revokedOtherSessions = await revokeOtherSessions(user.id, request.sessionTokenHash, { runQuery })
      await recordAudit({
        client,
        request,
        action: user.password_hash ? 'account.password_change' : 'account.password_set',
        entityType: 'user',
        entityId: String(user.id),
        after: { revokedOtherSessions },
      })
      return { status: 'ok', user: toPublicUser(updated), revokedOtherSessions }
    })

    if (outcome.status === 'invalid_code') {
      const failure = await registerLoginFailure({ email: user.email }).catch(() => null)
      if (failure?.lockedUntil && new Date(failure.lockedUntil).getTime() > Date.now()) {
        throw tooManyAttempts(retryAfterSeconds(failure.lockedUntil))
      }
      throw new HttpError(401, 'کد تأیید نادرست است', { code: 'invalid_code' })
    }

    await clearLoginThrottle({ email: user.email }).catch(() => {})
    return { ok: true, user: outcome.user, revokedOtherSessions: outcome.revokedOtherSessions }
  })

  app.post('/logout-all', { config: ipLimitConfig(config.auth.twoFactorRateLimit) }, async (request, reply) => {
    assertBrowserCsrf(request)
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })

    const { keepCurrent } = parseBody(logoutAllSchema, request.body)
    const revokedCount = keepCurrent
      ? await revokeOtherSessions(request.authUser.id, request.sessionTokenHash)
      : await revokeAllSessions(request.authUser.id)

    await recordAudit({
      request,
      action: 'account.logout_all',
      entityType: 'user',
      entityId: String(request.authUser.id),
      after: { keepCurrent, revokedCount },
    })

    if (!keepCurrent) clearAuthCookies(reply)
    return { ok: true, revokedCount }
  })

  app.delete('/account', { config: ipLimitConfig(config.auth.twoFactorRateLimit) }, async (request, reply) => {
    assertBrowserCsrf(request)
    if (!request.authUser) throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })

    const data = parseBody(
      z.object({
        password: z.string().max(200).optional(),
        confirm: z.boolean().optional(),
        code: z.string().trim().min(6).max(20).optional(),
      }),
      request.body,
    )

    const { rows } = await query(
      'SELECT id, email, role, status, password_hash, totp_secret, totp_enabled_at FROM users WHERE id = $1',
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
    } else if (data.confirm !== true) {
      throw new HttpError(422, 'لطفاً حذف دائمی حساب را تأیید کنید', {
        code: 'validation_failed',
        fields: { confirm: 'تأیید حذف حساب لازم است' },
      })
    }

    const outcome = await withTransaction(async (client) => {
      const runQuery = (text, params) => client.query(text, params)
      const { rows: lockedRows } = await runQuery(
        'SELECT id, email, role, status, totp_secret, totp_enabled_at FROM users WHERE id = $1 FOR UPDATE',
        [request.authUser.id],
      )
      const locked = lockedRows[0]
      if (!locked || locked.status !== 'active') {
        throw new HttpError(401, 'حساب پیدا نشد', { code: 'unauthorized' })
      }

      if (locked.totp_enabled_at && locked.totp_secret) {
        if (!data.code) {
          throw new HttpError(422, 'کد تأیید دو مرحله‌ای لازم است', {
            code: 'two_factor_required',
            fields: { code: 'کد ۶ رقمی یا کد بازیابی را وارد کنید' },
          })
        }
        const validCode = await consumeSecondFactor({
          userId: locked.id,
          secret: locked.totp_secret,
          email: locked.email,
          code: data.code,
          runQuery,
        })
        if (!validCode) return { status: 'invalid_code', email: locked.email }
      }

      if (locked.role === 'admin') {
        const { rows: adminRows } = await runQuery(
          `SELECT id FROM users WHERE role = 'admin' AND status = 'active' FOR UPDATE`,
        )
        if (adminRows.length <= 1) {
          throw new HttpError(409, 'تنها مدیر فعال سیستم نمی‌تواند حساب خود را حذف کند', {
            code: 'last_admin',
          })
        }
      }

      await runQuery('DELETE FROM push_subscriptions WHERE user_id = $1', [locked.id])
      await recordAudit({
        client,
        request,
        action: 'account.self_delete',
        entityType: 'user',
        entityId: String(locked.id),
        before: { role: locked.role, status: locked.status },
        after: { deleted: true },
      })
      await runQuery('DELETE FROM users WHERE id = $1', [locked.id])
      return { status: 'ok', email: locked.email }
    })

    if (outcome.status === 'invalid_code') {
      const failure = await registerLoginFailure({ email: outcome.email }).catch(() => null)
      if (failure?.lockedUntil && new Date(failure.lockedUntil).getTime() > Date.now()) {
        throw tooManyAttempts(retryAfterSeconds(failure.lockedUntil))
      }
      throw new HttpError(401, 'کد تأیید نادرست است', { code: 'invalid_code' })
    }

    await clearLoginThrottle({ email: outcome.email }).catch(() => {})
    clearAuthCookies(reply)
    return { ok: true }
  })
}
