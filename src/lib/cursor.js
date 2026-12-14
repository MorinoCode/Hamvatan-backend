import { HttpError } from './httpError.js'

// cursor برای keyset pagination: پایدار و بدون هزینه‌ی offset عمیق.
// محتوای cursor فقط کلید مرتب‌سازی است (زمان + شناسه، و برای صف‌ها باکت
// اولویت)؛ داده‌ای از کاربر در آن ذخیره نمی‌شود.

const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/
const ID_PATTERN = /^\d{1,18}$/
// امتیاز relevance در SQL با round(...,6) ساخته می‌شود؛ همان قالب را می‌پذیریم.
const SCORE_PATTERN = /^\d{1,6}(\.\d{1,6})?$/

// regex به‌تنهایی «2026-02-31» یا ماه ۱۳ را رد نمی‌کند و Postgres روی آن‌ها
// خطای 22008 می‌دهد (۵۰۰)؛ تاریخ تقویمی واقعی را اینجا بررسی می‌کنیم.
function isRealTimestamp(value) {
  if (!ISO_PATTERN.test(value)) return false
  const [year, month, day, hour, minute, second] = value.match(/\d+/g).map(Number)
  if (year < 1 || hour > 23 || minute > 59 || second > 59) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  date.setUTCFullYear(year)
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

export function encodeCursor(parts) {
  return Buffer.from(parts.join('|'), 'utf8').toString('base64url')
}

function invalidCursor() {
  return new HttpError(422, 'نشانگر صفحه معتبر نیست', { code: 'invalid_cursor' })
}

/**
 * @param {string} value cursor دریافتی
 * @param {{ withBucket?: boolean }} options صف‌ها باکت اولویت هم دارند
 * @returns {{ bucket: number, createdAt: string, id: string }}
 */
export function decodeCursor(value, { withBucket = false } = {}) {
  let raw
  try {
    raw = Buffer.from(String(value), 'base64url').toString('utf8')
  } catch {
    throw invalidCursor()
  }

  const parts = raw.split('|')
  const expected = withBucket ? 3 : 2
  if (parts.length !== expected) throw invalidCursor()

  const bucket = withBucket ? Number(parts[0]) : 0
  const createdAt = withBucket ? parts[1] : parts[0]
  const id = withBucket ? parts[2] : parts[1]

  if (!Number.isInteger(bucket) || bucket < 0 || bucket > 1) throw invalidCursor()
  if (!isRealTimestamp(createdAt)) throw invalidCursor()
  if (!ID_PATTERN.test(id)) throw invalidCursor()

  return { bucket, createdAt, id }
}

/** cursor جست‌وجوی مرتب‌شده بر اساس امتیاز: (score, published_at, id). */
export function encodeScoredCursor({ score, createdAt, id }) {
  return encodeCursor([score, createdAt, String(id)])
}

export function decodeScoredCursor(value) {
  let raw
  try {
    raw = Buffer.from(String(value), 'base64url').toString('utf8')
  } catch {
    throw invalidCursor()
  }

  const parts = raw.split('|')
  if (parts.length !== 3) throw invalidCursor()

  const [score, createdAt, id] = parts
  if (!SCORE_PATTERN.test(score)) throw invalidCursor()
  if (!isRealTimestamp(createdAt)) throw invalidCursor()
  if (!ID_PATTERN.test(id)) throw invalidCursor()

  return { score, createdAt, id }
}
