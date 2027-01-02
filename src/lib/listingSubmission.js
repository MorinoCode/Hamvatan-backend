import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { isSafeHttpUrl, sanitizeHttpUrl, sanitizePlainText } from './sanitize.js'
import { SLUG_PATTERN } from './queryParams.js'

// قواعد مشترک ثبت آگهی توسط کاربر (متفرقه و کاری). اسکیمای هر مسیر فیلدهای
// اختصاصی خودش را دارد، ولی متن/ایمیل/تصویر/توکن و پیام موفقیت اینجاست تا دو
// مسیر با هم از هم جدا نشوند.

export const LISTING_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// تصویر فقط از آپلود خود سایت پذیرفته می‌شود؛ همان مسیر عمومی `ad-requests`
// چون آپلود فرم سایت همین‌جاست و فایل UUID غیرقابل حدس دارد.
export const UPLOADED_IMAGE_PATTERN =
  /^\/api\/media\/(?:classifieds|ad-requests)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$/i

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

/** متن پاک‌شده با حداقل/حداکثر طول؛ پیام خطا در همان فیلد برمی‌گردد. */
export function boundedText(min, max, label) {
  return z
    .string({ error: `${label} را وارد کنید` })
    .transform((value) => sanitizePlainText(value))
    .refine((value) => value.length >= min, `${label} باید حداقل ${min} نویسه باشد`)
    .refine((value) => value.length <= max, `${label} حداکثر ${max} نویسه است`)
}

export function optionalBoundedText(max, label) {
  return z
    .union([z.string(), z.null(), z.undefined()])
    .transform((value) => {
      if (value === null || value === undefined) return null
      const sanitized = sanitizePlainText(value)
      return sanitized ? sanitized : null
    })
    .refine(
      (value) => value === null || value.length <= max,
      `${label} حداکثر ${max} نویسه است`,
    )
    .default(null)
}

export const emailField = z
  .string({ error: 'ایمیل را وارد کنید' })
  .transform((value) => sanitizePlainText(value).replace(/\s+/g, '').toLowerCase())
  .refine(
    (value) => value.length >= 6 && value.length <= 254 && EMAIL_PATTERN.test(value),
    'ایمیل معتبر نیست',
  )

export const slugField = z
  .string({ error: 'شناسه دسته را انتخاب کنید' })
  .transform((value) => sanitizePlainText(value))
  .refine((value) => SLUG_PATTERN.test(value), 'شناسه معتبر نیست')

export const optionalSlugField = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((value) => {
    if (value === null || value === undefined) return null
    const sanitized = sanitizePlainText(value)
    return sanitized ? sanitized : null
  })
  .refine((value) => value === null || SLUG_PATTERN.test(value), 'شناسه معتبر نیست')
  .default(null)

/** مبلغ به عدد یا null؛ رشته خالی (فرم سایت) هم null می‌شود. */
export const moneyField = z
  .union([z.number(), z.string(), z.null(), z.undefined()])
  .transform((value) => {
    if (value === null || value === undefined) return null
    if (typeof value === 'string' && value.trim() === '') return null
    return Number(value)
  })
  .refine(
    (value) => value === null || (Number.isFinite(value) && value >= 0 && value <= 100_000_000),
    'مبلغ معتبر نیست',
  )
  .default(null)

/** نشانی اختیاری http(s) با پیام فارسی برای همان فیلد. */
export function optionalHttpUrl(max, label) {
  return z
    .union([z.string(), z.null(), z.undefined()])
    .transform((value) => {
      if (value === null || value === undefined) return null
      const trimmed = sanitizeHttpUrl(value)
      return trimmed ? trimmed : null
    })
    .refine((value) => value === null || value.length <= max, `${label} طولانی‌تر از حد مجاز است`)
    .refine(
      (value) => value === null || isSafeHttpUrl(value),
      `${label} باید با http:// یا https:// شروع شود`,
    )
    .default(null)
}

export const nullableImageUrl = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((value) => {
    if (value === null || value === undefined) return null
    const trimmed = sanitizeHttpUrl(value)
    return trimmed === '' ? null : trimmed
  })
  .refine((value) => value === null || value.length <= 2048, 'نشانی تصویر طولانی‌تر از حد مجاز است')
  .refine(
    (value) => value === null || UPLOADED_IMAGE_PATTERN.test(value),
    'نشانی تصویر معتبر نیست؛ فایل را از همین فرم آپلود کنید',
  )
  .default(null)

export const nullableDimension = z
  .union([z.number(), z.string(), z.null(), z.undefined()])
  .transform((value) => (value === null || value === undefined || value === '' ? null : Number(value)))
  .refine(
    (value) => value === null || (Number.isInteger(value) && value > 0 && value <= 10000),
    'ابعاد تصویر معتبر نیست',
  )
  .default(null)

export const MAX_CLASSIFIED_IMAGES = 6

const classifiedImageItemSchema = z.object({
  url: z
    .string()
    .transform((value) => sanitizeHttpUrl(value))
    .refine((value) => value.length > 0 && value.length <= 2048, 'نشانی تصویر معتبر نیست')
    .refine(
      (value) => UPLOADED_IMAGE_PATTERN.test(value),
      'نشانی تصویر معتبر نیست؛ فایل را از همین فرم آپلود کنید',
    ),
  width: nullableDimension,
  height: nullableDimension,
})

export const classifiedImagesField = z
  .array(classifiedImageItemSchema)
  .max(MAX_CLASSIFIED_IMAGES, `حداکثر ${MAX_CLASSIFIED_IMAGES} تصویر مجاز است`)
  .optional()

/**
 * تصویر باید ابعاد داشته باشد؛ جدول `classified_ad_images` هر دو را الزام می‌کند.
 * خطا با نام فیلد برمی‌گردد تا در فرم کنار همان فیلد دیده شود.
 */
export function assertImageDimensions({ imageUrl, imageWidth, imageHeight, images }) {
  if (Array.isArray(images)) {
    for (const img of images) {
      if (!img.width || !img.height) {
        return { imageWidth: 'برای هر تصویر، عرض و ارتفاع لازم است' }
      }
    }
    return null
  }
  if (!imageUrl) return
  if (!imageWidth || !imageHeight) {
    return { imageWidth: 'برای تصویر، عرض و ارتفاع لازم است' }
  }
  return null
}

/**
 * لیست تصاویر آگهی متفرقه را یکدست می‌کند (سازگار با هر دو فیلد جدید `images` و قدیمی `imageUrl`).
 * خروجی `undefined` یعنی در PATCH تغییری در تصاویر خواسته نشده است.
 */
export function normalizeClassifiedImages({ images, imageUrl, imageWidth, imageHeight }) {
  if (Array.isArray(images)) {
    const seen = new Set()
    const unique = []
    for (const img of images) {
      if (seen.has(img.url)) continue
      seen.add(img.url)
      unique.push({ url: img.url, width: img.width ?? null, height: img.height ?? null })
      if (unique.length >= MAX_CLASSIFIED_IMAGES) break
    }
    return unique
  }
  if (imageUrl === undefined) return undefined
  if (!imageUrl) return []
  return [{ url: imageUrl, width: imageWidth ?? null, height: imageHeight ?? null }]
}

/** اسلاگ یکتا و کوتاه؛ کاربر آن را نمی‌بیند و فقط برای URL جزئیات است. */
export function newListingSlug() {
  return `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
}

/**
 * سازگاری قیمت با نوع قیمت؛ همان قاعده‌ای که قید `classified_price_rule` در
 * دیتابیس نگه می‌دارد، ولی با پیام فیلد‌محور برای فرم.
 */
export function priceFieldErrors({ priceType, priceAmount }) {
  if (priceType === 'free' || priceType === 'negotiable') {
    if (priceAmount !== null) return { priceAmount: 'برای این نوع قیمت، مبلغ را خالی بگذارید' }
    return null
  }
  if (priceAmount === null || priceAmount <= 0) {
    return { priceAmount: 'برای قیمت ثابت یا ماهانه، مبلغ را وارد کنید' }
  }
  return null
}

/** پاسخ یکسان هر دو مسیر پس از ثبت. */
export function listingReceipt(row, { kind, duplicate }) {
  return {
    kind,
    id: String(row.id),
    slug: row.slug,
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    statusToken: row.public_token,
    duplicate,
    message: duplicate
      ? 'این آگهی شبیه آگهی قبلی شماست و برای بررسی اولویت‌دار علامت خورد.'
      : 'آگهی شما ثبت شد و پس از تأیید تیم مدیریت در سایت نمایش داده می‌شود.',
    warning: 'این لینک حاوی کد پیگیری است که امکان مدیریت آگهی را می‌دهد. لطفاً این لینک را محرمانه نگه دارید و با کسی به اشتراک نگذارید. در صورت افشا، هر کسی می‌تواند آگهی را ویرایش، تمدید یا ببندد.',
  }
}

/**
 * نرمال‌سازی شماره تلفن به فرمت E.164 (+country_code + national_number).
 * کاراکترهای غیرعددی حذف می‌شوند، پیش‌شمارهٔ 0 حذف می‌شود، پیش‌شمارهٔ کشور اضافه می‌شود.
 * برای سوئد: پیش‌شمارهٔ 46 + شماره ملی (بدون 0 پیش‌شمارهٔ ملی).
 * @param {string|null|undefined} raw
 * @returns {string|null}
 */
export function normalizePhone(raw) {
  if (!raw) return null
  const latin = String(raw)
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
  const digits = latin.replace(/\D/g, '')
  if (!digits) return null
  // اگر با 00 یا + شروع شده، پیش‌شمارهٔ کشور وجود دارد
  if (digits.startsWith('00')) {
    return '+' + digits.slice(2)
  }
  if (digits.startsWith('46')) {
    // سوئد: 46 پیش‌شمارهٔ کشور
    return '+' + digits
  }
  if (digits.startsWith('0')) {
    // سوئد: حذف 0 پیش‌شمارهٔ ملی، اضافه کردن +46
    return '+46' + digits.slice(1)
  }
  // پیش‌فرض: سوئد (+46)
  return '+46' + digits
}

/**
 * اعتبارسنجی و نرمال‌سازی شماره تلفن برای فیلد فرم.
 * حداکثر 40 نویسه (قبل از نرمال‌سازی) و خروجی E.164.
 */
export const phoneField = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((value) => {
    if (value === null || value === undefined) return null
    const sanitized = sanitizePlainText(value)
    return sanitized ? sanitizePlainText(value) : null
  })
  .refine(
    (value) => value === null || value.length <= 40,
    'شماره تماس حداکثر ۴۰ نویسه است',
  )
  .transform((value) => (value ? normalizePhone(value) : null))
  .refine(
    (value) => value === null || /^\+46\d{7,12}$/.test(value),
    'شماره تماس باید با پیش‌شمارهٔ سوئد (+46) باشد',
  )
  .default(null)

/**
 * شناسه ردیف تکراری (همان فرستنده + همان عنوان در ۲۴ ساعت اخیر، رد نشده).
 * @param {Object} params
 * @param {Function} params.query
 * @param {string} params.table
 * @param {string} params.email
 * @param {string} params.title
 * @returns {Promise<string|null>}
 */
export async function findDuplicate({ query, table, email, title }) {
  if (!['classified_ads', 'job_ads'].includes(table)) {
    throw new Error(`جدول پشتیبانی‌نشده برای تشخیص تکراری: ${table}`)
  }
  const { rows } = await query(
    `SELECT id
       FROM ${table}
      WHERE contact_email = $1
        AND lower(btrim(title)) = lower(btrim($2))
        AND status <> 'rejected'
        AND created_at > now() - interval '24 hours'
      ORDER BY created_at DESC
      LIMIT 1`,
    [email, title],
  )
  return rows[0]?.id ?? null
}
