import { z } from 'zod'
import { query } from '../../db/pool.js'
import { SLUG_PATTERN } from '../../lib/queryParams.js'
import { normalizeEmail, sanitizeHttpUrl, sanitizePlainText } from '../../lib/sanitize.js'
import {
  UPLOADED_BUSINESS_LOGO_PATH,
  booleanField,
  businessSlugField,
  nullableEmailAddress,
  nullableImageUrl,
  nullableIsoDate,
  nullableJobSalaryPeriod,
  nullableMoney,
  nullableOptionalText,
  nullableSlug,
  nullableUrl,
  optionalId,
  optionalNullableText,
  optionalPhone,
  optionalText,
  requiredId,
  text,
  unprocessable,
} from './validators.js'

// --- اخبار -------------------------------------------------------------------

export const NEWS_STATUSES = ['draft', 'pending', 'published', 'rejected', 'archived']

const newsReadingTimeField = z
  .union([z.number(), z.string(), z.null()])
  .transform((value) => (value === null || value === '' ? null : Number(value)))
  .refine(
    (value) => value === null || (Number.isInteger(value) && value >= 1 && value <= 120),
    'زمان مطالعه باید عددی بین ۱ تا ۱۲۰ دقیقه باشد',
  )

// یک خط خالی، پاراگراف را در خروجی عمومی جدا می‌کند؛ فاصله‌ها حفظ می‌شوند.
const newsBodyField = z
  .union([z.string(), z.null()])
  .transform((value) => sanitizePlainText(value))
  .refine((value) => value.length <= 20000, 'حداکثر ۲۰۰۰۰ نویسه مجاز است')

export const newsSchema = z.object({
  title: text(200).refine((value) => value.length >= 5, 'عنوان باید حداقل ۵ نویسه باشد'),
  slug: nullableSlug,
  categorySlug: z.string().trim().regex(SLUG_PATTERN, 'دسته خبر را انتخاب کنید'),
  sourceSlug: nullableSlug,
  sourceUrl: nullableUrl,
  summary: optionalText(500),
  titleSv: optionalNullableText(200),
  excerptSv: optionalNullableText(500),
  bodySv: newsBodyField.optional(),
  coverImageUrl: nullableImageUrl.optional().transform((value) => value ?? null),
  imageAlt: optionalNullableText(200),
  body: newsBodyField,
  readingTime: newsReadingTimeField,
  status: z.enum(NEWS_STATUSES),
  publishedAt: nullableIsoDate,
  sendPush: z.boolean().optional().default(false),
  pushScope: z.enum(['category', 'urgent']).optional().default('category'),
})

export const newsPatchSchema = newsSchema.partial()

export const newsQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  category: z.string().trim().regex(SLUG_PATTERN, 'شناسه دسته معتبر نیست').optional(),
  status: z.enum(NEWS_STATUSES).optional(),
  swedish: z.enum(['yes', 'no']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

/** انتشار بدون متن/خلاصه یعنی کارت و صفحه خبر خالی؛ همان‌جا رد می‌شود. */
export function assertNewsPublishable({ status, body, summary }) {
  if (status !== 'published') return
  const fields = {}
  if (!body) fields.body = 'برای انتشار، متن خبر را وارد کنید'
  if (!summary) fields.summary = 'برای انتشار، خلاصه خبر را وارد کنید'
  if (Object.keys(fields).length) throw unprocessable(fields)
}

/**
 * کاور بدون متن جانشین یعنی تصویری که صفحه‌خوان نمی‌تواند توصیفش کند؛ همان
 * تصویر در og:image و image sitemap هم می‌رود، پس توضیحش بخشی از خود خبر است.
 */
export function assertNewsImageAlt({ coverImageUrl, imageAlt }) {
  if (!coverImageUrl) return
  if (imageAlt && imageAlt.trim()) return
  throw unprocessable({
    imageAlt: 'برای تصویر کاور، متن جانشین (alt) را بنویسید؛ صفحه‌خوان و موتور جست‌وجو همین را می‌خوانند',
  })
}

// --- آگهی‌های کاری -----------------------------------------------------------

export const JOB_STATUSES = ['draft', 'pending_review', 'active', 'paused', 'expired', 'rejected']

// enum دیتابیس با اسلاگ فرانت هم‌نام نیست (full_time ↔ full-time).
export const DB_TO_JOB_TYPE = {
  full_time: 'full-time',
  part_time: 'part-time',
  remote: 'remote',
  internship: 'internship',
  temporary: 'temporary',
}

export const JOB_TYPE_TO_DB = {
  'full-time': 'full_time',
  'part-time': 'part_time',
  remote: 'remote',
  internship: 'internship',
  temporary: 'temporary',
}

const listingDescriptionField = z
  .union([z.string(), z.null()])
  .transform((value) => sanitizePlainText(value))
  .refine((value) => value.length >= 10, 'توضیحات باید حداقل ۱۰ نویسه باشد')
  .refine((value) => value.length <= 20000, 'حداکثر ۲۰۰۰۰ نویسه مجاز است')

export const jobSchema = z.object({
  title: text(120).refine((value) => value.length >= 3, 'عنوان باید حداقل ۳ نویسه باشد'),
  slug: nullableSlug,
  categorySlug: z.string().trim().regex(SLUG_PATTERN, 'دسته شغلی را انتخاب کنید'),
  citySlug: nullableSlug,
  employmentType: z.enum(Object.keys(JOB_TYPE_TO_DB), { error: 'نوع همکاری معتبر نیست' }),
  companyName: text(120).refine((value) => value.length >= 2, 'نام کارفرما باید حداقل ۲ نویسه باشد'),
  description: listingDescriptionField,
  isRemote: z.boolean().default(false),
  salaryMin: nullableMoney,
  salaryMax: nullableMoney,
  salaryPeriod: nullableJobSalaryPeriod,
  salaryCurrency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/, 'کد ارز باید سه حرف باشد')
    .transform((value) => value.toUpperCase())
    .default('SEK'),
  contactEmail: nullableEmailAddress,
  contactPhone: nullableOptionalText(40).optional().default(null),
  applyUrl: nullableUrl,
  status: z.enum(JOB_STATUSES),
  publishedAt: nullableIsoDate,
  expiresAt: nullableIsoDate,
  sendPush: z.boolean().optional().default(false),
})

export const jobPatchSchema = jobSchema.partial()

export const jobQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  category: z.string().trim().regex(SLUG_PATTERN, 'شناسه دسته معتبر نیست').optional(),
  status: z.enum(JOB_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

/** آگهی منتشرشده بدون راه تماس در سایت دیده می‌شود اما قابل پیگیری نیست. */
export function assertJobPublishable({
  status,
  contactEmail,
  contactPhone,
  applyUrl,
  salaryMin,
  salaryMax,
  publishedAt,
  expiresAt,
}) {
  const fields = {}
  if (status !== 'draft' && !contactEmail && !contactPhone && !applyUrl) {
    fields.contactEmail = 'برای انتشار، ایمیل تماس، شماره تماس یا نشانی درخواست را وارد کنید'
  }
  if (salaryMin !== null && salaryMax !== null && salaryMin > salaryMax) {
    fields.salaryMin = 'حداقل حقوق نباید بیشتر از حداکثر باشد'
  }
  if (publishedAt && expiresAt && Date.parse(expiresAt) <= Date.parse(publishedAt)) {
    fields.expiresAt = 'تاریخ انقضا باید بعد از تاریخ انتشار باشد'
  }
  if (Object.keys(fields).length) throw unprocessable(fields)
}

// --- آگهی‌های متفرقه ---------------------------------------------------------

export const CLASSIFIED_STATUSES = ['draft', 'pending_review', 'active', 'paused', 'expired', 'rejected']
export const CLASSIFIED_PRICE_TYPES = ['fixed', 'negotiable', 'free', 'per_month']

export const classifiedSchema = z.object({
  title: text(120).refine((value) => value.length >= 3, 'عنوان باید حداقل ۳ نویسه باشد'),
  slug: nullableSlug,
  categorySlug: z.string().trim().regex(SLUG_PATTERN, 'دسته آگهی را انتخاب کنید'),
  citySlug: nullableSlug,
  description: listingDescriptionField,
  priceType: z.enum(CLASSIFIED_PRICE_TYPES, { error: 'نوع قیمت معتبر نیست' }),
  priceAmount: nullableMoney,
  currency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/, 'کد ارز باید سه حرف باشد')
    .transform((value) => value.toUpperCase())
    .default('SEK'),
  contactName: nullableOptionalText(120),
  contactEmail: nullableEmailAddress,
  contactPhone: nullableOptionalText(40),
  status: z.enum(CLASSIFIED_STATUSES),
  publishedAt: nullableIsoDate,
  expiresAt: nullableIsoDate,
  sendPush: z.boolean().optional().default(false),
})

export const classifiedPatchSchema = classifiedSchema.partial()

export const classifiedQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  category: z.string().trim().regex(SLUG_PATTERN, 'شناسه دسته معتبر نیست').optional(),
  status: z.enum(CLASSIFIED_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

/** قیدهای DB پیش از رسیدن به آن‌جا با خطای فیلدی بررسی می‌شوند. */
export function assertClassifiedPublishable({
  status,
  priceType,
  priceAmount,
  contactEmail,
  contactPhone,
  publishedAt,
  expiresAt,
}) {
  const fields = {}
  if (status !== 'draft' && !contactEmail && !contactPhone) {
    fields.contactEmail = 'برای انتشار، ایمیل یا شماره تماس را وارد کنید'
  }
  if ((priceType === 'fixed' || priceType === 'per_month') && priceAmount === null) {
    fields.priceAmount = 'برای این نوع قیمت، مبلغ را وارد کنید'
  }
  if (publishedAt && expiresAt && Date.parse(expiresAt) <= Date.parse(publishedAt)) {
    fields.expiresAt = 'تاریخ انقضا باید بعد از تاریخ انتشار باشد'
  }
  if (Object.keys(fields).length) throw unprocessable(fields)
}

// --- کسب‌وکارها --------------------------------------------------------------

const nullableBusinessLogoUrl = z
  .union([z.string(), z.null()])
  .transform((value) => {
    if (value === null) return null
    const trimmed = sanitizeHttpUrl(value)
    return trimmed === '' ? null : trimmed
  })
  .refine((value) => value === null || value.length <= 2048, 'نشانی طولانی‌تر از حد مجاز است')
  .refine(
    (value) =>
      value === null || /^https?:\/\/[^\s]+$/i.test(value) || UPLOADED_BUSINESS_LOGO_PATH.test(value),
    'نشانی لوگو باید با http:// یا https:// شروع شود یا فایل آپلودشده باشد',
  )

export const businessSchema = z.object({
  name: text(120).refine((value) => value.length >= 2, 'نام کسب‌وکار باید حداقل ۲ نویسه باشد'),
  slug: businessSlugField,
  categoryId: requiredId('دسته کسب‌وکار را انتخاب کنید'),
  cityId: optionalId,
  tagline: optionalText(160),
  description: optionalText(5000),
  contactEmail: z
    .union([z.string(), z.null()])
    .transform((value) => (value ? normalizeEmail(value) : null))
    .refine(
      (value) => value === null || (value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)),
      'ایمیل معتبر نیست',
    )
    .default(null),
  contactPhone: optionalPhone,
  websiteUrl: nullableUrl.default(null),
  logoUrl: nullableBusinessLogoUrl.default(null),
  address: optionalNullableText(240),
  mapsUrl: nullableUrl.optional().default(null),
  openingHours: optionalNullableText(240),
  instagramUrl: nullableUrl.optional().default(null),
  telegramUrl: nullableUrl.optional().default(null),
  isPublished: booleanField.default(false),
})

export const businessPatchSchema = businessSchema.partial()

export const businessQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  category: z.string().regex(SLUG_PATTERN, 'شناسه دسته معتبر نیست').optional(),
  state: z.enum(['published', 'draft']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

export const businessPublishSchema = z.object({ isPublished: booleanField })

export async function assertBusinessReferences({ categoryId, cityId }) {
  const fields = {}
  // cast به bigint تا شناسه بزرگ‌تر از بازه smallint به خطای ۵۰۰ تبدیل نشود.
  if (categoryId) {
    const { rows } = await query('SELECT 1 FROM business_categories WHERE id = $1::bigint', [categoryId])
    if (!rows.length) fields.categoryId = 'دسته انتخاب‌شده وجود ندارد'
  }
  if (cityId) {
    const { rows } = await query('SELECT 1 FROM locations WHERE id = $1::bigint AND is_active', [cityId])
    if (!rows.length) fields.cityId = 'شهر انتخاب‌شده وجود ندارد'
  }
  if (Object.keys(fields).length) throw unprocessable(fields)
}
