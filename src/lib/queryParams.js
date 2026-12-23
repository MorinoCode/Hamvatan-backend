import { z } from 'zod'
import { HttpError } from './httpError.js'
import { sanitizePlainText } from './sanitize.js'

// پارس و اعتبارسنجی کوئری‌های فهرست (خبر/آگهی/تبلیغ) در یک جا.
// هر مقدار نامعتبر ۴۲۲ با خطای همان پارامتر برمی‌گرداند تا کلاینت بتواند
// خطا را کنار فیلد مربوطه نشان دهد.

export const SLUG_PATTERN = /^(?=.{1,64}$)[a-z0-9]+(-[a-z0-9]+)*$/
/** فقط رشته‌ی غیرخالی را قبول می‌کند؛ `?category=` مثل «پارامتر نیامده» رفتار می‌شود. */
export function pickString(value) {
  if (typeof value !== 'string') return undefined
  const cleaned = sanitizePlainText(value)
  return cleaned === '' ? undefined : cleaned
}

function validationError(error) {
  const fields = {}
  for (const issue of error.issues) {
    const key = issue.path[0]
    if (typeof key === 'string' && !fields[key]) fields[key] = issue.message
  }
  return new HttpError(422, 'پارامترهای درخواست معتبر نیست', { code: 'invalid_query', fields })
}

/** اعتبارسنجی کوئری با هر اسکیمایی (مثل /ads?placement=...). */
export function parseQuery(schema, query = {}) {
  const result = schema.safeParse(query)
  if (!result.success) throw validationError(result.error)
  return result.data
}

export const PUBLIC_MAX_LIMIT = 50
const CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,512}$/
const MAX_SEARCH_LENGTH = 64

/**
 * الگوی ILIKE برای «شامل بودن»؛ `%` و `_` و `\` کاربر فرار می‌شوند تا عبارت
 * جست‌وجو به الگوی دلخواه تبدیل نشود (SQL با `ESCAPE '\\'` اجرا می‌شود).
 */
export function likeContains(value) {
  return `%${value.replace(/[\\%_]/g, (character) => `\\${character}`)}%`
}

/**
 * کوئری فهرست‌های عمومی: `category` + `city` + `limit` + `cursor` (keyset).
 *
 * `offset` عامداً پذیرفته نمی‌شود: با رشد محتوا صفحه‌های عمیق O(offset) کند
 * می‌شوند و شمارش کل هم در هر درخواست هزینه دارد. فقط `offset=0` (اولین
 * صفحه‌ی کلاینت‌های قدیمی) بی‌صدا نادیده گرفته می‌شود.
 */
export function parseCursorQuery(query = {}, { defaultLimit = 20 } = {}) {
  const fields = {}

  const rawOffset = pickString(query.offset)
  if (rawOffset !== undefined && Number(rawOffset) !== 0) {
    fields.offset = 'فهرست‌ها با cursor صفحه‌بندی می‌شوند؛ offset پشتیبانی نمی‌شود'
  }

  const rawLimit = pickString(query.limit)
  const limit = rawLimit === undefined ? defaultLimit : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > PUBLIC_MAX_LIMIT) {
    fields.limit = `limit باید عددی بین ۱ تا ${PUBLIC_MAX_LIMIT} باشد`
  }

  const category = pickString(query.category)
  if (category !== undefined && !SLUG_PATTERN.test(category)) {
    fields.category = 'شناسه دسته معتبر نیست'
  }

  // فیلتر شهر برای صفحه‌های دسته×شهر؛ همان قرارداد slug بقیهٔ مسیرها.
  const city = pickString(query.city)
  if (city !== undefined && !SLUG_PATTERN.test(city)) {
    fields.city = 'شناسه شهر معتبر نیست'
  }

  // جست‌وجوی متنی سمت سرور: کاربر برای یافتن آگهی قدیمی لازم نیست صفحه‌ها را
  // ورق بزند؛ ترتیب keyset همان می‌ماند و cursor با q هم کار می‌کند.
  const rawQ = pickString(query.q)
  let search
  if (rawQ !== undefined) {
    search = rawQ.replace(/\s+/g, ' ').trim()
    if (search.length < 2) {
      fields.q = 'عبارت جست‌وجو باید حداقل ۲ نویسه باشد'
    } else if (search.length > MAX_SEARCH_LENGTH) {
      fields.q = `عبارت جست‌وجو حداکثر ${MAX_SEARCH_LENGTH} نویسه است`
    }
  }

  const cursor = pickString(query.cursor)
  if (cursor !== undefined && !CURSOR_PATTERN.test(cursor)) {
    throw new HttpError(422, 'نشانگر صفحه معتبر نیست', { code: 'invalid_cursor' })
  }

  if (Object.keys(fields).length > 0) {
    throw new HttpError(422, 'پارامترهای درخواست معتبر نیست', { code: 'invalid_query', fields })
  }

  return { category, city, limit, cursor: cursor ?? null, q: search ?? null }
}

/** شناسه داخلی (bigint) یا slug — در URL هر دو پذیرفته می‌شود. */
export function isNumericId(value) {
  return typeof value === 'string' && /^\d{1,18}$/.test(value)
}

/** بدنه‌ی کوچک (رویداد تبلیغ) با قواعد یکسان. */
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

export { validationError }
