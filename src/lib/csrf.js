import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { config } from '../config.js'

// لایه سوم ضد CSRF (کنار SameSite=Lax و allowlist مبدأ):
// ۱) مرورگر متادیتای Sec-Fetch-Site را خودش می‌گذارد و صفحه‌ی سایت دیگر نمی‌تواند
//    آن را جعل کند؛ `cross-site` برای درخواست تغییردهنده رد می‌شود.
// ۲) توکن double-submit: کوکی خواندنی + هدر یکسان؛ برای نشست‌های معتبر، توکن
//    با HMAC به هش توکن نشست گره می‌خورد تا بمباران/کاشت کوکی بی‌اثر شود.

export const CSRF_COOKIE = 'tillsamans_csrf'
export const CSRF_HEADER = 'x-csrf-token'
export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

const HEX_48_PATTERN = /^[0-9a-f]{48}$/

function signSessionCsrf(sessionTokenHash, nonce) {
  return createHmac('sha256', config.auth.csrfSecret)
    .update(`${sessionTokenHash}:${nonce}`)
    .digest('hex')
    .slice(0, 24)
}

export function createCsrfToken(sessionTokenHash = null) {
  if (!sessionTokenHash) return randomBytes(24).toString('hex')
  const nonce = randomBytes(12).toString('hex')
  return `${nonce}${signSessionCsrf(sessionTokenHash, nonce)}`
}

export function isBoundCsrfToken(token, sessionTokenHash) {
  if (!sessionTokenHash) return typeof token === 'string' && token.length > 0
  if (typeof token !== 'string' || !HEX_48_PATTERN.test(token)) return false
  const nonce = token.slice(0, 24)
  return tokensMatch(token, `${nonce}${signSessionCsrf(sessionTokenHash, nonce)}`)
}

export function csrfCookieOptions() {
  return {
    path: '/',
    sameSite: 'lax',
    httpOnly: false,
    secure: config.session.secureCookie,
    // هم‌طول با نشست تا کوکی CSRF پیش از نشست منقضی نشود.
    maxAge: config.session.ttlDays * 24 * 60 * 60,
  }
}

export function tokensMatch(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function isCrossSiteRequest(secFetchSite) {
  return String(secFetchSite ?? '').trim().toLowerCase() === 'cross-site'
}

/**
 * آیا این درخواست از یک مرورگر آمده؟ مرورگرها Sec-Fetch-Site/Mode یا کوکی
 * CSRF را می‌فرستند.
 */
export function isBrowserRequest(request) {
  return Boolean(
    request.headers['sec-fetch-site'] ||
      request.headers['sec-fetch-mode'] ||
      request.cookies?.[CSRF_COOKIE],
  )
}

export function csrfTokenIsValid(request) {
  const cookieToken = request.cookies?.[CSRF_COOKIE]
  if (!tokensMatch(request.headers[CSRF_HEADER], cookieToken)) return false
  if (request.sessionTokenHash && !isBoundCsrfToken(cookieToken, request.sessionTokenHash)) return false
  return true
}
