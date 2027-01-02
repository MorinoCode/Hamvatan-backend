// پاک‌سازی ورودی: قبل از اعتبارسنجی، نویسه‌های کنترلی و نامرئی حذف/نرمال می‌شوند.
// خروجی HTML همیشه توسط React escape می‌شود، پس اینجا همه‌چیز «متن خالص» می‌شود
// تا تگ/کاراکتر کنترلی حتی به دیتابیس هم نرسد.

// شامل C0 و C1 (کنترل‌های استاندارد و کنترل‌های ویندوزی) و جداکننده‌های خط یونیکد.
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/g
// Zero-width space، LRM/RLM، نویسه‌های جهت‌دهی و BOM — ZWNJ (\u200C) عمداً می‌ماند
// چون بخشی از املای درست فارسی است (مثل «می‌روم»).
const INVISIBLE_NOISE = /[\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g

export function stripControlChars(value) {
  return typeof value === 'string' ? value.replace(CONTROL_CHARS, '') : ''
}

export function normalizeEmail(value) {
  return stripControlChars(String(value ?? ''))
    .replace(INVISIBLE_NOISE, '')
    .replace(/\s+/g, '')
    .toLowerCase()
    .normalize('NFKC')
}

export function sanitizeDisplayName(value) {
  return stripControlChars(String(value ?? ''))
    .replace(INVISIBLE_NOISE, '')
    .replace(/[ \t\r\n\u00A0]+/g, ' ')
    .trim()
}

// شماره/متن آزاد (برای آینده)، همان قواعد بالا بدون تغییر حروف.
export function sanitizePlainText(value) {
  return stripControlChars(String(value ?? ''))
    .replace(INVISIBLE_NOISE, '')
    .trim()
}

/** نشانی http(s) پاک‌شده؛ نویسه کنترلی/نامرئی هرگز در URL ذخیره نمی‌شود. */
export function sanitizeHttpUrl(value) {
  return sanitizePlainText(value).replace(/\s+/g, '')
}

/**
 * اعتبارسنجی دقیق نشانی http(s): پارس واقعی با URL، رد کردن userinfo
 * (`https://trusted.com@evil.com`) و الزام هاست معتبر.
 */
export function isSafeHttpUrl(value) {
  if (typeof value !== 'string' || !value || /\s/.test(value)) return false
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (!parsed.hostname) return false
    if (parsed.username || parsed.password) return false
    return true
  } catch {
    return false
  }
}

// نام نمایشی: حروف (فارسی/لاتین)، اعراب، نیم‌فاصله، رقم، فاصله و چند نشانه امن.
export const DISPLAY_NAME_PATTERN = /^[\p{L}\p{M}\u200C\d .'’_-]{2,60}$/u
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
