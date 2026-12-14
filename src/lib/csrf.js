import { randomBytes, timingSafeEqual } from 'node:crypto'

// لایه سوم ضد CSRF (کنار SameSite=Lax و allowlist مبدأ):
// ۱) مرورگر متادیتای Sec-Fetch-Site را خودش می‌گذارد و صفحه‌ی سایت دیگر نمی‌تواند
//    آن را جعل کند؛ `cross-site` برای درخواست تغییردهنده رد می‌شود.
// ۲) توکن double-submit: کوکی خواندنی + هدر یکسان. اگر روزی allowlist مبدأ اشتباه
//    شود، مهاجم هم‌سایت (subdomain) بدون خواندن کوکی نمی‌تواند هدر درست بسازد.

export const CSRF_COOKIE = 'tillsamans_csrf'
export const CSRF_HEADER = 'x-csrf-token'
export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export function createCsrfToken() {
  return randomBytes(24).toString('hex')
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
 * آیا این درخواست از یک مرورگر آمده؟ مرورگرها Sec-Fetch-Site/Mode را همیشه
 * می‌فرستند؛ کلاینت‌های غیرمرورگر (curl، سرویس‌ها) نمی‌توانند کوکی قربانی را
 * در مرورگر دیگری بفرستند، پس الزام توکن برایشان بی‌اثر است.
 */
export function isBrowserRequest(request) {
  return Boolean(request.headers['sec-fetch-site'] || request.headers['sec-fetch-mode'])
}

export function csrfTokenIsValid(request) {
  return tokensMatch(request.headers[CSRF_HEADER], request.cookies?.[CSRF_COOKIE])
}
