import { z } from 'zod'
import { query } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { SLUG_PATTERN } from '../../lib/queryParams.js'
import { normalizeEmail, sanitizeHttpUrl, sanitizePlainText } from '../../lib/sanitize.js'

export const ID_PATTERN = /^\d{1,18}$/

// تصویر آپلودشده در مسیر هم‌مبدأ ذخیره می‌شود (`/api/media/ads/<uuid>.<ext>`)
// و نباید کلاینت مجبور شود دامنه را هاردکد کند؛ مسیر دستی همچنان باید http(s) باشد.
// کاور خبر هم از مسیر خودش سرو می‌شود (`/api/media/news/...`)؛ قاعده یکی است.
export const UPLOADED_IMAGE_PATH =
  /^\/api\/media\/(?:ads|businesses|news|ad-requests)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$/i

// لوگوی آپلودشده در مسیر هم‌مبدأ ذخیره می‌شود و نباید کلاینت دامنه را هاردکد کند.
export const UPLOADED_BUSINESS_LOGO_PATH =
  /^\/api\/media\/businesses\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$/i

export const isImageUrl = (value) => /^https?:\/\/[^\s]+$/i.test(value) || UPLOADED_IMAGE_PATH.test(value)

export function unprocessable(fields) {
  return new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}

export function parseId(value) {
  const id = String(value)
  if (!ID_PATTERN.test(id)) throw new HttpError(404, 'موردی با این شناسه پیدا نشد', { code: 'not_found' })
  return id
}

export const text = (max) =>
  z
    .string()
    .transform((value) => sanitizePlainText(value))
    .refine((value) => value.length <= max, `حداکثر ${max} نویسه مجاز است`)

export const optionalText = (max) =>
  text(max)
    .optional()
    .transform((value) => (value ? value : null))

// مثل optionalText ولی `null` را هم می‌پذیرد: پنل وقتی فیلد اختیاری را خالی
// می‌کند همان null می‌فرستد و ستون دیتابیس هم nullable است؛ ردکردن null یعنی
// «پاک‌کردن ترجمه» در پنل خطای اعتبارسنجی می‌دهد.
export const optionalNullableText = (max) =>
  z
    .union([z.string(), z.null()])
    .optional()
    .transform((value) => (typeof value === 'string' ? sanitizePlainText(value) : ''))
    .refine((value) => value.length <= max, `حداکثر ${max} نویسه مجاز است`)
    .transform((value) => (value ? value : null))

// برای فیلدهای اختیاری: null یا رشته خالی یعنی «پاک کن»؛ بقیه باید http(s) باشد.
export const nullableUrl = z
  .union([z.string(), z.null()])
  .transform((value) => {
    if (value === null) return null
    const trimmed = sanitizeHttpUrl(value)
    return trimmed === '' ? null : trimmed
  })
  .refine((value) => value === null || value.length <= 2048, 'نشانی طولانی‌تر از حد مجاز است')
  .refine(
    (value) => value === null || /^https?:\/\/[^\s]+$/i.test(value),
    'نشانی باید با http:// یا https:// شروع شود',
  )

export const nullableImageUrl = z
  .union([z.string(), z.null()])
  .transform((value) => {
    if (value === null) return null
    const trimmed = sanitizeHttpUrl(value)
    return trimmed === '' ? null : trimmed
  })
  .refine((value) => value === null || value.length <= 2048, 'نشانی طولانی‌تر از حد مجاز است')
  // null یعنی «بدون تصویر»؛ پنل برای آگهی متنی/کارتی همین را می‌فرستد.
  .refine(
    (value) => value === null || isImageUrl(value),
    'نشانی تصویر باید با http:// یا https:// شروع شود یا فایل آپلودشده باشد',
  )

export const nullableDimension = z
  .union([z.number(), z.string(), z.null()])
  .transform((value) => (value === null || value === '' ? null : Number(value)))
  .refine(
    (value) => value === null || (Number.isInteger(value) && value > 0 && value <= 10000),
    'ابعاد تصویر باید عددی بین ۱ تا ۱۰۰۰۰ باشد',
  )

export const booleanField = z
  .union([z.boolean(), z.literal(0), z.literal(1), z.enum(['true', 'false'])])
  .transform((value) => value === true || value === 1 || value === 'true')

export const priorityField = z
  .union([z.number(), z.string()])
  .transform((value) => (value === '' ? 0 : Number(value)))
  .refine(
    (value) => Number.isInteger(value) && value >= -1000 && value <= 1000,
    'اولویت باید عددی بین ۱۰۰۰- تا ۱۰۰۰ باشد',
  )

export const isoDate = z
  .string()
  .trim()
  .refine((value) => !Number.isNaN(Date.parse(value)), 'تاریخ معتبر نیست')
  .transform((value) => new Date(value).toISOString())

export const placementCodesField = z
  .array(z.string().trim().regex(SLUG_PATTERN, 'شناسه جایگاه معتبر نیست'))
  .min(1, 'حداقل یک جایگاه انتخاب کنید')
  .max(8, 'حداکثر ۸ جایگاه برای هر آگهی مجاز است')
  .transform((codes) => [...new Set(codes)])

export const versionField = z.coerce.number().int().positive('نسخه معتبر نیست')

export const requiredId = (message) =>
  z
    .union([z.string(), z.number()])
    .transform((value) => String(value).trim())
    .refine((value) => ID_PATTERN.test(value), message)

export const optionalId = z
  .union([z.string(), z.number(), z.null()])
  .transform((value) => {
    if (value === null) return null
    const trimmed = String(value).trim()
    return trimmed === '' ? null : trimmed
  })
  .refine((value) => value === null || ID_PATTERN.test(value), 'شناسه معتبر نیست')
  // Zod 4 فیلدهایی که undefined را در ورودی می‌پذیرند در صورت «نیامدن کلید»
  // همچنان لازم می‌شمارد؛ default صریح، بدنه‌های ناقص را هم می‌پذیرد.
  .default(null)

// slug اختیاری است؛ خالی یعنی از نام ساخته شود. الگو همان قید دیتابیس است.
export const businessSlugField = z
  .union([z.string(), z.null()])
  .transform((value) => sanitizePlainText(value).toLowerCase())
  .refine(
    (value) => value === '' || (value.length >= 2 && value.length <= 120 && SLUG_PATTERN.test(value)),
    'نشانی فقط با حروف لاتین کوچک، عدد و خط تیره مجاز است',
  )

export const optionalPhone = z
  .union([z.string(), z.null()])
  .transform((value) => (value ? sanitizePlainText(String(value)).replace(/\s+/g, ' ') : null))
  .refine(
    (value) => value === null || (value.length <= 40 && /^[+0-9()\-\s]{3,40}$/.test(value)),
    'شماره تلفن معتبر نیست',
  )
  .default(null)

export const nullableSlug = z
  .union([z.string(), z.null()])
  .transform((value) => (value ? sanitizePlainText(String(value)).toLowerCase() : null))
  .refine(
    (value) => value === null || (value.length <= 120 && SLUG_PATTERN.test(value)),
    'شناسه فقط با حروف لاتین کوچک، عدد و خط تیره مجاز است',
  )

export const nullableIsoDate = z
  .union([z.string(), z.null()])
  .transform((value) => {
    if (value === null) return null
    const trimmed = String(value).trim()
    return trimmed === '' ? null : trimmed
  })
  .refine((value) => value === null || !Number.isNaN(Date.parse(value)), 'تاریخ معتبر نیست')
  .transform((value) => (value === null ? null : new Date(value).toISOString()))

export const nullableMoney = z
  .union([z.number(), z.string(), z.null()])
  .transform((value) => (value === null || String(value).trim() === '' ? null : Number(value)))
  .refine(
    (value) => value === null || (Number.isFinite(value) && value >= 0 && value <= 100_000_000),
    'مبلغ باید عددی نامنفی باشد',
  )

export const nullableEmailAddress = z
  .union([z.string(), z.null()])
  .transform((value) => {
    if (value === null) return null
    const trimmed = normalizeEmail(String(value))
    return trimmed === '' ? null : trimmed
  })
  .refine(
    (value) => value === null || (value.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)),
    'ایمیل معتبر نیست',
  )

export const JOB_SALARY_PERIODS = ['hour', 'month', 'year', 'total']

export const nullableJobSalaryPeriod = z
  .union([z.string(), z.null()])
  .transform((value) => (value ? String(value) : null))
  .refine((value) => value === null || JOB_SALARY_PERIODS.includes(value), 'دوره پرداخت معتبر نیست')

// فیلدهای متنی اختیاری فرم پنل ممکن است null بفرستند؛ رشته خالی هم null است.
export const nullableOptionalText = (max) =>
  z
    .union([z.string(), z.null()])
    .transform((value) => (value === null ? '' : sanitizePlainText(value)))
    .refine((value) => value.length <= max, `حداکثر ${max} نویسه مجاز است`)
    .transform((value) => (value.length ? value : null))

/** عنوان لاتین → slug؛ برای عنوان فارسی یک شناسه یکتا جایگزین می‌شود. */
export function slugifyTitle(value, fallbackPrefix) {
  const ascii = String(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)

  return ascii || `${fallbackPrefix}-${Date.now().toString(36)}`
}

const SLUG_TABLES = new Set(['news_articles', 'job_ads', 'classified_ads', 'companies'])

/** برای slug خودکار، به‌جای خطا یک پسوند عددی اضافه می‌شود. */
export async function uniqueSlug(table, base, excludeId = null) {
  if (!SLUG_TABLES.has(table)) {
    throw new Error(`جدول نامعتبر برای ساخت slug: ${table}`)
  }
  const root = String(base).slice(0, 110)
  let candidate = root
  let suffix = 2

  for (let attempts = 0; attempts < 1000; attempts++) {
    const { rows } = await query(
      `SELECT 1 FROM ${table} WHERE slug = $1${excludeId ? ' AND id <> $2::bigint' : ''} LIMIT 1`,
      excludeId ? [candidate, excludeId] : [candidate],
    )
    if (!rows.length) return candidate
    candidate = `${root}-${suffix++}`.slice(0, 120)
  }

  return `${root.slice(0, 96)}-${Date.now().toString(36)}`
}
