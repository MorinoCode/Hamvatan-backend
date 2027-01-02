import qrcode from 'qrcode'
import { config } from '../../config.js'
import { query } from '../../db/pool.js'
import {
  CSRF_COOKIE,
  createCsrfToken,
  csrfCookieOptions,
  csrfTokenIsValid,
  isBrowserRequest,
} from '../../lib/csrf.js'
import { HttpError } from '../../lib/httpError.js'
import { ipRateLimitKey } from '../../lib/rateLimitKey.js'
import { hashSessionToken, sessionCookieOptions } from '../../lib/session.js'
import {
  createRecoveryCodes,
  encryptTotpSecret,
  hashRecoveryCode,
  newTotpSecret,
  totpFor,
  verifyTotp,
} from '../../lib/twoFactor.js'

export const PUBLIC_USER_COLUMNS =
  'id, email, display_name, role, email_verified_at, (password_hash IS NOT NULL) AS has_password, created_at'

// پیام خطای یکسان برای جلوگیری از user-enumeration oracle
export const LOGIN_FAILED_MESSAGE = 'ایمیل یا رمز عبور نادرست است'

export function tooManyAttempts(retryAfter) {
  return new HttpError(429, 'تعداد تلاش‌های ورود بیش از حد مجاز است. لطفاً بعداً تلاش کنید.', {
    code: 'too_many_attempts',
    retryAfter: Math.max(1, retryAfter),
    headers: { 'Retry-After': String(Math.max(1, retryAfter)) },
  })
}

export function toPublicUser(row) {
  return {
    id: String(row.id),
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    emailVerified: Boolean(row.email_verified_at),
    hasPassword: row.has_password !== undefined ? Boolean(row.has_password) : true,
    createdAt: row.created_at,
  }
}

export function parseBody(schema, body) {
  const result = schema.safeParse(body ?? {})
  if (result.success) return result.data

  const fields = {}
  for (const issue of result.error.issues) {
    const key = issue.path[0]
    if (typeof key === 'string' && !fields[key]) fields[key] = issue.message
  }
  throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}

export function setSessionCookie(reply, token) {
  reply.setCookie(config.session.cookieName, token, sessionCookieOptions())
  reply.setCookie(CSRF_COOKIE, createCsrfToken(hashSessionToken(token)), csrfCookieOptions())
}

export function clearAuthCookies(reply) {
  reply.clearCookie(config.session.cookieName, {
    path: '/',
    httpOnly: true,
    sameSite: config.session.sameSite,
    secure: config.session.secureCookie,
  })
  reply.clearCookie(CSRF_COOKIE, {
    path: '/',
    sameSite: 'lax',
    secure: config.session.secureCookie,
  })
}

export function assertBrowserCsrf(request) {
  if (isBrowserRequest(request) && !csrfTokenIsValid(request)) {
    throw new HttpError(403, 'نشانهٔ امنیتی (CSRF) نامعتبر است؛ صفحه را تازه کنید', {
      code: 'csrf_token_invalid',
    })
  }
}

export function ipLimitConfig(rateLimit) {
  return { rateLimit: { ...rateLimit, keyGenerator: ipRateLimitKey } }
}

export async function enqueueAccountEmail({ recipient, template, token }) {
  await query(
    `INSERT INTO notification_outbox (recipient, template, payload)
     VALUES ($1, $2, $3::jsonb)`,
    [recipient, template, JSON.stringify({ token })],
  )
}

export async function setupTwoFactor(userId, { runQuery = query } = {}) {
  const secret = newTotpSecret()
  const { rows } = await runQuery('SELECT email FROM users WHERE id = $1', [userId])
  const user = rows[0]
  if (!user) throw new HttpError(404, 'حساب پیدا نشد', { code: 'not_found' })

  const totp = totpFor(secret, user.email)
  const otpauthUrl = totp.toString()
  const qrDataUrl = await qrcode.toDataURL(otpauthUrl)
  const recoveryCodes = createRecoveryCodes(10)

  await runQuery(`UPDATE users SET totp_secret = $1, updated_at = now() WHERE id = $2`, [
    encryptTotpSecret(secret),
    userId,
  ])

  return { secret, otpauthUrl, qrDataUrl, recoveryCodes }
}

export async function consumeSecondFactor({ userId, secret, email, code, runQuery = query }) {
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
