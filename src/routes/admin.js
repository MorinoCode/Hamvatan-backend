import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { config } from '../config.js'
import { query, withTransaction } from '../db/pool.js'
import { HttpError } from '../lib/httpError.js'
import { requireRole, requireStepUp } from '../lib/authGuard.js'
import { SAFE_METHODS, csrfTokenIsValid, isBrowserRequest } from '../lib/csrf.js'
import { recordAudit } from '../lib/audit.js'
import { csvCell } from '../lib/csv.js'
import { reportGuard } from '../lib/reportGuard.js'
import { ctrPercent } from '../lib/adMetrics.js'
import { loadContentReport, resolveContentReport } from '../lib/contentReports.js'
import { assertAdminScope } from '../lib/adminPolicy.js'
import { loadAllAppConfigs, SEMVER_PATTERN, updateAppConfig } from '../lib/appVersion.js'
import { newsReviewRoutes } from './adminNewsReview.js'
import {
  listOutboxNotifications,
  outboxSummary,
  retryOutboxNotification,
  OUTBOX_STATUSES,
} from '../lib/outboxAdmin.js'
import {
  dispatchPushEventsBatch,
  enqueuePushEvent,
  getPushOverview,
  listPushEvents,
} from '../lib/pushEvents.js'
import { listSearchGaps, SEARCH_SCOPES } from '../lib/searchStats.js'
import { rememberSlug } from '../lib/slugHistory.js'
import { pickLeastLoadedAssignee, toAssignee } from '../lib/assignment.js'
import { revokeAllSessions } from '../lib/session.js'
import { parseBody, parseQuery, pickString, SLUG_PATTERN } from '../lib/queryParams.js'
import { countTotal, listResponse, TOTAL_COLUMN } from '../lib/paginatedList.js'
import { decodeCursor, encodeCursor } from '../lib/cursor.js'
import { normalizeEmail, sanitizeHttpUrl, sanitizePlainText } from '../lib/sanitize.js'
import { assertCreativeConsistent } from '../lib/adCreative.js'
import { assertCreativeImageFits, loadPlacementImageRules } from '../lib/placementImageRules.js'
import { creativeTypeSlug, placementFormatError } from '../lib/placements.js'
import {
  toAdminAd,
  toAdminAdRequest,
  toAdminAdvertiser,
  toAdminBusiness,
  toAdminCampaign,
  toAdminContentReport,
  toAdminClassified,
  toAdminJob,
  toAdminListing,
  toAdminNews,
  toAdminPlacement,
} from '../lib/serialize.js'

// پنل مدیریت: مدیریت تبلیغات در همه جایگاه‌های سایت + آگهی‌دهندگان، کمپین‌ها،
// جایگاه‌ها و آمار کلی. همه مسیرها با نقش `admin` محافظت می‌شوند.
// سایت عمومی همان ردیف‌های دیتابیس را از /api/ads می‌خواند؛ پس هر تغییری
// اینجا مستقیماً در سایت دیده می‌شود (کش کوتاه ۱۵ ثانیه‌ای لایه HTTP).

const ID_PATTERN = /^\d{1,18}$/
const CREATIVE_TYPES = { banner: 'banner', 'sponsored-card': 'sponsored_card', 'text-link': 'text_link' }
const CAMPAIGN_STATUSES = ['draft', 'active', 'paused', 'finished', 'archived']
const AD_STATES = ['live', 'scheduled', 'ended', 'inactive', 'paused', 'draft', 'archived']

// یک صفحه‌ی keyset: یک ردیف بیشتر از limit خوانده می‌شود تا وجود صفحه بعد
// بدون COUNT(*) معلوم شود؛ nextCursor فقط وقتی صفحه بعدی دارد برمی‌گردد.
// هر سه فراخوانی داخلی cursorPage مقدار map را صریح می‌دهند؛ پیش‌فرض هویتی
// (map = row => row) هیچ‌گاه انتخاب نمی‌شود و تابع پیش‌فرض هم اجرا نمی‌شود.
/* c8 ignore next */
function cursorPage(rows, { limit, map = (row) => row, cursorOf }) {
  const hasMore = rows.length > limit
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  return {
    items: page.map(map),
    limit,
    hasMore,
    nextCursor: hasMore && last ? cursorOf(last) : null,
  }
}

// وضعیت نمایش یک آگهی در یک جا؛ هم برای فیلتر SQL و هم برای خروجی JSON.
const AD_STATE_SQL = `
  CASE
    WHEN cr.deleted_at IS NOT NULL THEN 'archived'
    WHEN NOT cr.is_active THEN 'inactive'
    WHEN cp.status = 'draft' THEN 'draft'
    WHEN cp.status = 'paused' THEN 'paused'
    WHEN cp.status IN ('finished', 'archived') THEN 'ended'
    WHEN cp.starts_at > now() THEN 'scheduled'
    WHEN cp.ends_at <= now() THEN 'ended'
    WHEN NOT EXISTS (SELECT 1 FROM ad_creative_placements cpl WHERE cpl.creative_id = cr.id)
      AND EXISTS (
        SELECT 1 FROM ad_placement_waitlist wl
         WHERE wl.creative_id = cr.id AND wl.status = 'waiting'
      ) THEN 'waiting'
    ELSE 'live'
  END`

const AD_SELECT = `
  cr.id, cr.type, cr.title, cr.description, cr.sponsor,
  cr.image_url, cr.image_width, cr.image_height,
  cr.target_url, cr.cta_label, cr.priority, cr.is_active,
  cr.version, cr.deleted_at,
  cr.created_at, cr.updated_at,
  cp.id AS campaign_id, cp.name AS campaign_name, cp.status AS campaign_status,
  cp.starts_at, cp.ends_at, cp.budget_total, cp.version AS campaign_version,
  a.id AS advertiser_id, a.name AS advertiser_name,
  a.website_url AS advertiser_website_url, a.contact_email AS advertiser_contact_email,
  ${AD_STATE_SQL} AS state
`

function unprocessable(fields) {
  return new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}

function parseId(value) {
  const id = String(value)
  if (!ID_PATTERN.test(id)) throw new HttpError(404, 'موردی با این شناسه پیدا نشد', { code: 'not_found' })
  return id
}

const text = (max) =>
  z
    .string()
    .transform((value) => sanitizePlainText(value))
    .refine((value) => value.length <= max, `حداکثر ${max} نویسه مجاز است`)

const optionalText = (max) =>
  text(max)
    .optional()
    .transform((value) => (value ? value : null))

// مثل optionalText ولی `null` را هم می‌پذیرد: پنل وقتی فیلد اختیاری را خالی
// می‌کند همان null می‌فرستد و ستون دیتابیس هم nullable است؛ ردکردن null یعنی
// «پاک‌کردن ترجمه» در پنل خطای اعتبارسنجی می‌دهد.
const optionalNullableText = (max) =>
  z
    .union([z.string(), z.null()])
    .optional()
    .transform((value) => (typeof value === 'string' ? sanitizePlainText(value) : ''))
    .refine((value) => value.length <= max, `حداکثر ${max} نویسه مجاز است`)
    .transform((value) => (value ? value : null))

// تصویر آپلودشده در مسیر هم‌مبدأ ذخیره می‌شود (`/api/media/ads/<uuid>.<ext>`)
// و نباید کلاینت مجبور شود دامنه را هاردکد کند؛ مسیر دستی همچنان باید http(s) باشد.
// کاور خبر هم از مسیر خودش سرو می‌شود (`/api/media/news/...`)؛ قاعده یکی است.
const UPLOADED_IMAGE_PATH =
  /^\/api\/media\/(?:ads|businesses|news|ad-requests)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$/i
const isImageUrl = (value) => /^https?:\/\/[^\s]+$/i.test(value) || UPLOADED_IMAGE_PATH.test(value)

// برای فیلدهای اختیاری: null یا رشته خالی یعنی «پاک کن»؛ بقیه باید http(s) باشد.
const nullableUrl = z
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

const nullableImageUrl = z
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

const nullableDimension = z
  .union([z.number(), z.string(), z.null()])
  .transform((value) => (value === null || value === '' ? null : Number(value)))
  .refine(
    (value) => value === null || (Number.isInteger(value) && value > 0 && value <= 10000),
    'ابعاد تصویر باید عددی بین ۱ تا ۱۰۰۰۰ باشد',
  )

const booleanField = z
  .union([z.boolean(), z.literal(0), z.literal(1), z.enum(['true', 'false'])])
  .transform((value) => value === true || value === 1 || value === 'true')

const priorityField = z
  .union([z.number(), z.string()])
  .transform((value) => (value === '' ? 0 : Number(value)))
  .refine((value) => Number.isInteger(value) && value >= -1000 && value <= 1000, 'اولویت باید عددی بین ۱۰۰۰- تا ۱۰۰۰ باشد')

const isoDate = z
  .string()
  .trim()
  .refine((value) => !Number.isNaN(Date.parse(value)), 'تاریخ معتبر نیست')
  .transform((value) => new Date(value).toISOString())

const placementCodesField = z
  .array(z.string().trim().regex(SLUG_PATTERN, 'شناسه جایگاه معتبر نیست'))
  .min(1, 'حداقل یک جایگاه انتخاب کنید')
  .max(8, 'حداکثر ۸ جایگاه برای هر آگهی مجاز است')
  .transform((codes) => [...new Set(codes)])

const creativeSchema = z.object({
  campaignId: z
    .union([z.string(), z.number()])
    .transform((value) => String(value).trim())
    .refine((value) => ID_PATTERN.test(value), 'کمپین معتبر نیست'),
  type: z.enum(['banner', 'sponsored-card', 'text-link']),
  title: optionalText(200),
  description: optionalText(600),
  sponsor: optionalText(120),
  imageUrl: nullableImageUrl,
  imageWidth: nullableDimension,
  imageHeight: nullableDimension,
  targetUrl: nullableUrl,
  ctaLabel: optionalText(40),
  priority: priorityField,
  isActive: booleanField,
  placementCodes: placementCodesField,
  // اگر جایگاه پر باشد، آگهی به جای خطا در صف انتظار ثبت می‌شود.
  queue: booleanField.optional(),
})

const versionField = z.coerce.number().int().positive('نسخه معتبر نیست')

const creativePatchSchema = creativeSchema
  .partial()
  .omit({ campaignId: true })
  .extend({ version: versionField })

const advertiserSchema = z.object({
  name: text(120).refine((value) => value.length >= 2, 'نام آگهی‌دهنده باید حداقل ۲ نویسه باشد'),
  contactEmail: z
    .union([z.string(), z.null()])
    .transform((value) => (value ? normalizeEmail(value) : null))
    .refine(
      (value) => value === null || (value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)),
      'ایمیل معتبر نیست',
    ),
  websiteUrl: nullableUrl,
})

const advertiserPatchSchema = advertiserSchema.partial()

const campaignSchema = z.object({
  advertiserId: z
    .union([z.string(), z.number()])
    .transform((value) => String(value).trim())
    .refine((value) => ID_PATTERN.test(value), 'آگهی‌دهنده معتبر نیست'),
  name: text(160).refine((value) => value.length >= 2, 'نام کمپین باید حداقل ۲ نویسه باشد'),
  status: z.enum(CAMPAIGN_STATUSES),
  startsAt: isoDate,
  endsAt: isoDate,
  budgetTotal: z
    .union([z.number(), z.string(), z.null()])
    .transform((value) => (value === null || value === '' ? null : Number(value)))
    .refine((value) => value === null || (Number.isFinite(value) && value >= 0), 'بودجه معتبر نیست'),
})

const campaignPatchSchema = campaignSchema
  .partial()
  .omit({ advertiserId: true })
  .extend({ version: versionField })

const campaignDuplicateSchema = z.object({
  name: optionalText(160),
  startsAt: isoDate.optional(),
  endsAt: isoDate.optional(),
})

const campaignExtendSchema = z.object({
  days: z.coerce.number().int().min(1).max(365),
  version: versionField,
})

// --- کسب‌وکارها (دایرکتوری عمومی) --------------------------------------

const requiredId = (message) =>
  z
    .union([z.string(), z.number()])
    .transform((value) => String(value).trim())
    .refine((value) => ID_PATTERN.test(value), message)

const optionalId = z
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

// slug اختیاری است؛ خالی يعني از نام ساخته شود. الگو همان قید دیتابیس است.
const businessSlugField = z
  .union([z.string(), z.null()])
  .transform((value) => sanitizePlainText(value).toLowerCase())
  .refine(
    (value) => value === '' || (value.length >= 2 && value.length <= 120 && SLUG_PATTERN.test(value)),
    'نشانی فقط با حروف لاتین کوچک، عدد و خط تیره مجاز است',
  )

const optionalPhone = z
  .union([z.string(), z.null()])
  .transform((value) => (value ? sanitizePlainText(String(value)).replace(/\s+/g, ' ') : null))
  .refine(
    (value) => value === null || (value.length <= 40 && /^[+0-9()\-\s]{3,40}$/.test(value)),
    'شماره تلفن معتبر نیست',
  )
  .default(null)

// لوگوی آپلودشده در مسیر هم‌مبدأ ذخیره می‌شود و نباید کلاینت دامنه را هاردکد کند.
const UPLOADED_BUSINESS_LOGO_PATH =
  /^\/api\/media\/businesses\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$/i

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

const businessSchema = z.object({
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
  isPublished: booleanField.default(false),
})

const businessPatchSchema = businessSchema.partial()

const businessQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  category: z.string().regex(SLUG_PATTERN, 'شناسه دسته معتبر نیست').optional(),
  state: z.enum(['published', 'draft']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

const businessPublishSchema = z.object({ isPublished: booleanField })

const adRequestQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  status: z.enum(['pending', 'needs_info', 'approved', 'rejected']).optional(),
  assigned: z.union([z.literal('me'), z.literal('unassigned'), z.string().regex(ID_PATTERN)]).optional(),
  // درخواست‌های باز بیش از ۴۸ ساعت (SLA کارتابل).
  overdue: z.literal('only').optional(),
  // فیلتر درخواست‌های علامت‌خورده به‌عنوان تکراری (item 7).
  duplicates: z.enum(['only', 'exclude']).optional(),
  sort: z.enum(['oldest', 'newest']).default('oldest'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  mode: z.enum(['offset', 'cursor']).default('offset'),
  cursor: z.string().trim().max(200).optional(),
})

const adRequestRejectSchema = z.object({
  // پنل وقتی فیلد توضیح را خالی می‌گذارد همان `null` می‌فرستد؛
  // optionalText این مقدار را رد می‌کرد و «رد» با یادداشت خالی ۴۲۲ می‌گرفت.
  note: optionalNullableText(500),
  reason: z.enum(['incomplete', 'incompatible', 'prohibited', 'duplicate', 'other']).optional(),
  version: versionField.optional(),
})

const adRequestContentSchema = z
  .object({
  advertiserName: text(120).refine((value) => value.length >= 2, 'نام برند باید حداقل ۲ نویسه باشد'),
  contactName: text(120).refine((value) => value.length >= 2, 'نام تماس باید حداقل ۲ نویسه باشد'),
  contactEmail: z
    .union([z.string(), z.null()])
    .transform((value) => {
      const trimmed = value ? value.trim() : ''
      return trimmed ? normalizeEmail(trimmed) : null
    })
    .refine(
      (value) =>
        value === null ||
        (value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)),
      'ایمیل معتبر نیست',
    )
    .default(null),
  contactPhone: optionalText(32),
  message: optionalText(1000),
  placementCode: z.string().trim().regex(SLUG_PATTERN, 'شناسه جایگاه معتبر نیست'),
  type: z.enum(['banner', 'sponsored-card', 'text-link']),
  title: optionalText(200),
  description: optionalText(600),
  sponsor: optionalText(120),
  imageUrl: nullableImageUrl,
  imageWidth: nullableDimension,
  imageHeight: nullableDimension,
  targetUrl: nullableUrl,
  ctaLabel: optionalText(40),
  version: versionField,
  })
  .refine((data) => Boolean(data.contactEmail || data.contactPhone), {
    path: ['contactPhone'],
    message: 'شماره تلفن یا ایمیل را وارد کنید',
  })

const adRequestMetaSchema = z.object({
  assignedTo: optionalId,
  internalNote: optionalText(1000),
  version: versionField,
})

const adRequestFairAssignSchema = z.object({
  version: versionField,
})

const approveSchema = z.object({
  startsAt: isoDate.optional(),
  durationDays: z.coerce.number().int().min(1).max(365).default(30),
  replaceCreativeId: optionalId,
  version: versionField.optional(),
  // مبلغ توافق‌شده با آگهی‌دهنده؛ اگر نیامده باشد مقدار قبلی حفظ می‌شود.
  agreedAmount: z
    .union([z.number(), z.string(), z.null()])
    .transform((value) =>
      value === null || value === '' ? null : Number(value),
    )
    .refine(
      (value) => value === null || (Number.isFinite(value) && value >= 0 && value <= 99_999_999),
      'مبلغ توافق‌شده معتبر نیست',
    )
    .optional(),
})

const bulkSchema = z.object({
  ids: z.array(z.string().regex(ID_PATTERN)).min(1).max(50),
  action: z.enum(['approve', 'reject', 'needs_info']),
  note: optionalText(500),
  reason: z.enum(['incomplete', 'incompatible', 'prohibited', 'duplicate', 'other']).optional(),
  durationDays: z.coerce.number().int().min(1).max(365).default(30),
})

const teamPatchSchema = z.object({
  role: z.enum(['member', 'moderator', 'finance', 'admin']).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  version: versionField,
})

// صندوق اعلان‌ها: فیلتر وضعیت/قالب و جست‌وجوی گیرنده؛ فقط خواندن + ارسال دوباره.
const outboxQuerySchema = z.object({
  status: z.enum(OUTBOX_STATUSES).optional(),
  template: z.string().trim().max(60).optional(),
  q: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

// کیفیت جست‌وجوی عمومی: کدام عبارت‌ها بیشترین «صفر نتیجه» را داشته‌اند.
const searchGapsQuerySchema = z.object({
  scope: z.enum(SEARCH_SCOPES).optional(),
  days: z.coerce.number().int().min(1).max(90).default(7),
  limit: z.coerce.number().int().min(1).max(50).default(20),
})

const auditQuerySchema = z.object({
  entityType: z.string().trim().max(40).optional(),
  entityId: z.string().trim().max(40).optional(),
  actor: z.string().regex(ID_PATTERN).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  // keyset برای پیمایش عمیق؛ در حالت cursor، total و offset برنمی‌گردند.
  mode: z.enum(['offset', 'cursor']).default('offset'),
  cursor: z.string().trim().max(200).optional(),
})

// صف بازبینی آگهی‌های کاربر (متفرقه/کاری).
const LISTING_STATUSES = ['draft', 'pending_review', 'active', 'paused', 'expired', 'rejected']

const listingQuerySchema = z.object({
  kind: z.enum(['classified', 'job']).optional(),
  status: z.enum(LISTING_STATUSES).optional(),
  q: z.string().trim().max(120).optional(),
  sort: z.enum(['oldest', 'newest']).default('oldest'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  mode: z.enum(['offset', 'cursor']).default('offset'),
  cursor: z.string().trim().max(200).optional(),
})

const listingApproveSchema = z.object({
  durationDays: z.coerce.number().int().min(1).max(90).default(30),
  version: versionField.optional(),
})

const listingRejectSchema = z.object({
  note: optionalText(500),
  reason: z.enum(['incomplete', 'incompatible', 'prohibited', 'duplicate', 'other']).optional(),
  version: versionField.optional(),
})

// صف گزارش تخلف محتوای عمومی (خبر/آگهی).
const contentReportQuerySchema = z.object({
  status: z.enum(['open', 'resolved', 'dismissed']).optional(),
  targetType: z.enum(['classified', 'job', 'news']).optional(),
  q: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

const contentReportResolveSchema = z.object({
  action: z.enum(['remove', 'dismiss']),
  // پنل برای «یادداشت خالی» صریحاً null می‌فرستد؛ optionalText فقط رشته/غایب
  // را می‌پذیرد و null را ۴۲۲ می‌کرد.
  note: z
    .union([z.string(), z.null()])
    .transform((value) => {
      const cleaned = value ? sanitizePlainText(value) : ''
      return cleaned ? cleaned : null
    })
    .refine((value) => value === null || value.length <= 500, 'حداکثر ۵۰۰ نویسه مجاز است')
    .default(null),
})

const reportQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  campaignId: z.string().regex(ID_PATTERN).optional(),
})

const adsQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  placement: z.string().regex(SLUG_PATTERN, 'شناسه جایگاه معتبر نیست').optional(),
  state: z.enum(AD_STATES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

const campaignsQuerySchema = z.object({
  advertiserId: z.string().regex(ID_PATTERN, 'آگهی‌دهنده معتبر نیست').optional(),
  status: z.enum(CAMPAIGN_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

const advertiserQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

const teamQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

const placementPatchSchema = z.object({
  label: text(120).refine((value) => value.length >= 2, 'برچسب باید حداقل ۲ نویسه باشد').optional(),
  maxItems: z.coerce.number().int().min(1).max(10).optional(),
  isActive: booleanField.optional(),
  basePrice: z
    .union([z.number(), z.string(), z.null()])
    .transform((value) =>
      value === null || value === '' ? null : Number(value),
    )
    .refine(
      (value) => value === null || (Number.isFinite(value) && value >= 0 && value <= 99_999_999),
      'قیمت پایه معتبر نیست',
    )
    .optional(),
})

function dbCreativeValues(creative) {
  return {
    type: CREATIVE_TYPES[creative.type],
    title: creative.title,
    description: creative.description,
    sponsor: creative.sponsor,
    imageUrl: creative.imageUrl,
    imageWidth: creative.imageWidth,
    imageHeight: creative.imageHeight,
    targetUrl: creative.targetUrl,
    ctaLabel: creative.ctaLabel,
  }
}

async function resolvePlacementIds(client, codes) {
  const { rows } = await client.query(
    'SELECT id, code, label_fa, allowed_types FROM ad_placements WHERE code = ANY($1::text[])',
    [codes],
  )
  const found = new Set(rows.map((row) => row.code))
  const missing = codes.filter((code) => !found.has(code))
  if (missing.length) {
    throw unprocessable({ placementCodes: `این جایگاه‌ها وجود ندارند: ${missing.join('، ')}` })
  }
  return rows
}

async function insertPlacements(client, creativeId, placements) {
  const values = []
  const params = []
  placements.forEach((placement, index) => {
    params.push(creativeId, placement.id, placement.weight ?? 1)
    values.push(`($${index * 3 + 1}, $${index * 3 + 2}, $${index * 3 + 3})`)
  })
  await client.query(
    `INSERT INTO ad_creative_placements (creative_id, placement_id, weight) VALUES ${values.join(', ')}`,
    params,
  )
}

async function loadAd(id) {
  const { rows } = await query(
    `SELECT ${AD_SELECT}
       FROM ad_creatives cr
       JOIN ad_campaigns cp ON cp.id = cr.campaign_id
       JOIN advertisers a ON a.id = cp.advertiser_id
      WHERE cr.id = $1`,
    [id],
  )
  const row = rows[0]
  if (!row) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'ad_not_found' })

  const [{ rows: placements }, { rows: queued }] = await Promise.all([
    query(
      `SELECT p.code
         FROM ad_creative_placements cpl
         JOIN ad_placements p ON p.id = cpl.placement_id
        WHERE cpl.creative_id = $1
        ORDER BY p.code`,
      [id],
    ),
    query(
      `SELECT p.code
         FROM ad_placement_waitlist w
         JOIN ad_placements p ON p.id = w.placement_id
        WHERE w.creative_id = $1 AND w.status = 'waiting'
        ORDER BY p.code`,
      [id],
    ),
  ])
  row.placement_codes = placements.map((item) => item.code)
  row.waitlisted_codes = queued.map((item) => item.code)
  return toAdminAd(row)
}

// --- درخواست‌های تبلیغات (صف بازبینی) --------------------------------------

const AD_REQUEST_SELECT = `
  r.id, r.status, r.advertiser_name, r.contact_name, r.contact_email,
  r.contact_phone, r.message,
  r.placement_code, p.label_fa AS placement_label,
  r.type, r.title, r.description, r.sponsor,
  r.image_url, r.image_width, r.image_height, r.target_url, r.cta_label,
  r.review_note, r.rejection_reason, r.internal_note, r.public_token, r.duplicate_of,
  r.agreed_amount, r.last_reminder_at,
  r.assigned_to, u.display_name AS assigned_to_name,
  r.version, r.reviewed_at, r.campaign_id, r.creative_id,
  p.max_items AS placement_max_items,
  (SELECT count(*)::int
     FROM ad_creative_placements cpl
     JOIN active_ad_creatives ac ON ac.id = cpl.creative_id
    WHERE cpl.placement_id = p.id) AS placement_live_ads,
  r.created_at, r.updated_at
`

async function loadAdRequest(id) {
  const { rows } = await query(
    `SELECT ${AD_REQUEST_SELECT}
       FROM ad_requests r
       LEFT JOIN ad_placements p ON p.code = r.placement_code
       LEFT JOIN users u ON u.id = r.assigned_to
      WHERE r.id = $1`,
    [id],
  )
  if (!rows[0]) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
  return toAdminAdRequest(rows[0])
}

// ظرفیت هر جایگاه در بازه کمپین؛ هم برای پیش‌بررسی فرم و هم برای ساخت آگهی.
async function placementAvailability(client, placements, startsAt, endsAt) {
  const result = []
  for (const placement of placements) {
    const usage = await placementUsage(client, placement.id, startsAt, endsAt)
    // max_items ستون NOT NULL است و live_ads از count(*) می‌آید؛ هیچ‌کدام null نمی‌شوند.
    const maxItems = Number(usage.max_items)
    const booked = Number(usage.live_ads)
    result.push({ ...placement, maxItems, booked, full: booked >= maxItems })
  }
  return result
}

async function placementUsage(client, placementId, startsAt, endsAt) {
  const { rows } = await client.query(
    `SELECT p.max_items,
            (SELECT count(*)::int
               FROM ad_creative_placements cpl
               JOIN ad_creatives cr ON cr.id = cpl.creative_id
               JOIN ad_campaigns cp ON cp.id = cr.campaign_id
              WHERE cpl.placement_id = p.id
                AND cr.is_active
                AND cr.deleted_at IS NULL
                AND cp.status = 'active'
                AND cp.starts_at < $3::timestamptz
                AND cp.ends_at > $2::timestamptz) AS live_ads
       FROM ad_placements p
      WHERE p.id = $1`,
    [placementId, startsAt, endsAt],
  )
  // شناسهٔ ورودی همیشه از یک ردیف موجود ad_placements آمده است.
  return rows[0]
}

async function enqueueNotification(client, { requestId, recipient, template, payload }) {
  await client.query(
    `INSERT INTO notification_outbox (request_id, recipient, template, payload)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [requestId, recipient, template, JSON.stringify(payload)],
  )
}

async function approveRequest({ id, options, request }) {
  const reviewedBy = request.authUser.id
  let result

  await withTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM ad_requests WHERE id = $1 FOR UPDATE', [id])
    const adRequest = rows[0]
    if (!adRequest) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
    if (options.version !== undefined && Number(options.version) !== Number(adRequest.version)) {
      throw new HttpError(409, 'این درخواست هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }
    if (!['pending', 'needs_info'].includes(adRequest.status)) {
      throw new HttpError(409, 'این درخواست قبلاً بررسی شده است', { code: 'already_reviewed' })
    }

    // درخواست‌های فرم تماس هنوز جایگاه/قالب ندارند؛ مدیر باید اول آن‌ها را در
    // «ویرایش اطلاعات» کامل کند و بعد تأیید کند.
    if (!adRequest.placement_code || !adRequest.type) {
      throw new HttpError(422, 'ابتدا جایگاه و قالب این درخواست را در «ویرایش» تعیین کنید', {
        code: 'request_incomplete',
        fields: { placementCode: 'جایگاه تعیین نشده است' },
      })
    }

    const { rows: placementRows } = await client.query(
      'SELECT id, code, label_fa, max_items, allowed_types FROM ad_placements WHERE code = $1 AND is_active',
      [adRequest.placement_code],
    )
    const placement = placementRows[0]
    if (!placement) {
      throw new HttpError(409, 'جایگاه این درخواست غیرفعال شده است', { code: 'placement_inactive' })
    }

    const formatError = placementFormatError([placement], creativeTypeSlug(adRequest.type))
    if (formatError) {
      throw new HttpError(409, formatError, { code: 'placement_incompatible' })
    }

    // گیت تصویر: همان قواعدی که پنل هشدار می‌دهد اینجا مسدود می‌کند؛ تصویر
    // بد نسبت/کوچک نباید با یک کلیک تأیید و روی سایت خراب دیده شود.
    // درخواست‌های تأییدشدهٔ قبلی دوباره بررسی نمی‌شوند (این مسیر فقط pending
    // است) و ردیف‌های زندهٔ قدیمی دست‌نخورده می‌مانند.
    const imageRules = await loadPlacementImageRules(client, [placement.id])
    assertCreativeImageFits([placement], imageRules, adRequest.type, {
      imageUrl: adRequest.image_url,
      imageWidth: adRequest.image_width,
      imageHeight: adRequest.image_height,
    })

    const startsAt = options.startsAt ?? new Date()
    const endsAt = new Date(new Date(startsAt).getTime() + options.durationDays * 86_400_000)
    const usage = await placementUsage(client, placement.id, startsAt, endsAt)
    if (usage.live_ads >= usage.max_items) {
      if (!options.replaceCreativeId) {
        throw new HttpError(409, 'ظرفیت این جایگاه پر است؛ یک آگهی را جایگزین کنید یا انتشار را زمان‌بندی کنید', {
          code: 'placement_full',
          fields: { replaceCreativeId: 'جایگاه پر است' },
        })
      }
      const { rows: replaced } = await client.query(
        `SELECT ac.id, ac.title
           FROM active_ad_creatives ac
           JOIN ad_creative_placements cpl ON cpl.creative_id = ac.id
          WHERE ac.id = $1 AND cpl.placement_id = $2`,
        [options.replaceCreativeId, placement.id],
      )
      if (!replaced[0]) {
        throw unprocessable({ replaceCreativeId: 'آگهی قابل جایگزینی در این جایگاه پیدا نشد' })
      }
      await client.query(
        'UPDATE ad_creatives SET is_active = false, version = version + 1, updated_at = now() WHERE id = $1',
        [options.replaceCreativeId],
      )
      await recordAudit({
        client,
        request,
        action: 'ad.replace',
        entityType: 'ad',
        entityId: options.replaceCreativeId,
        before: replaced[0],
        after: { isActive: false, replacedByRequestId: id },
      })
    }

    const { rows: advertiserRows } = adRequest.contact_email
      ? await client.query(
          'SELECT id FROM advertisers WHERE lower(contact_email) = $1 ORDER BY id LIMIT 1',
          [adRequest.contact_email],
        )
      : { rows: [] }
    let advertiserId = advertiserRows[0]?.id
    if (!advertiserId) {
      const { rows: created } = await client.query(
        'INSERT INTO advertisers (name, contact_email) VALUES ($1, $2) RETURNING id',
        [adRequest.advertiser_name, adRequest.contact_email],
      )
      advertiserId = created[0].id
    }

    // مبلغ توافق‌شده هم روی درخواست می‌ماند و هم به‌عنوان مبلغ قرارداد کمپین
    // ثبت می‌شود؛ گزارش درآمد از همین عدد می‌آید، نه از حدس.
    const agreedAmount =
      options.agreedAmount === undefined ? adRequest.agreed_amount : options.agreedAmount
    const campaignName = `${adRequest.advertiser_name} — ${placement.label_fa}`.slice(0, 160)
    const { rows: campaignRows } = await client.query(
      `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at, budget_total)
       VALUES ($1, $2, 'active', $3, $4, $5)
       RETURNING id`,
      [advertiserId, campaignName, startsAt, endsAt, agreedAmount],
    )
    const campaignId = campaignRows[0].id

    const { rows: creativeRows } = await client.query(
      `INSERT INTO ad_creatives
         (campaign_id, type, title, description, sponsor,
          image_url, image_width, image_height, target_url, cta_label, priority, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, true)
       RETURNING id`,
      [
        campaignId,
        adRequest.type,
        adRequest.title,
        adRequest.description,
        adRequest.sponsor || adRequest.advertiser_name,
        adRequest.image_url,
        adRequest.image_width,
        adRequest.image_height,
        adRequest.target_url,
        adRequest.cta_label,
      ],
    )
    const creativeId = creativeRows[0].id

    await client.query(
      'INSERT INTO ad_creative_placements (creative_id, placement_id) VALUES ($1, $2)',
      [creativeId, placement.id],
    )

    await client.query(
      `UPDATE ad_requests
          SET status = 'approved', campaign_id = $2, creative_id = $3,
              agreed_amount = $5,
              rejection_reason = NULL, review_note = NULL, reviewed_at = now(),
              reviewed_by = $4, version = version + 1, updated_at = now()
        WHERE id = $1`,
      [id, campaignId, creativeId, reviewedBy, agreedAmount],
    )

    await recordAudit({
      client,
      request,
      action: 'request.approve',
      entityType: 'ad_request',
      entityId: id,
      before: { status: adRequest.status },
      after: { status: 'approved', campaignId: String(campaignId), creativeId: String(creativeId) },
    })
    // فقط وقتی ایمیل داریم می‌توان اعلان ایمیلی فرستاد؛ درخواست‌های فقط-تلفنی
    // در پنل دیده و تلفنی پیگیری می‌شوند.
    if (adRequest.contact_email) {
      await enqueueNotification(client, {
        requestId: id,
        recipient: adRequest.contact_email,
        template: 'request_approved',
        payload: { title: adRequest.title, placement: placement.code, publicToken: adRequest.public_token },
      })
    }
    result = { campaignId, creativeId }
  })

  return { ...(await loadAdRequest(id)), ...result }
}

async function rejectRequest({ id, note, reason, version, request }) {
  let before
  await withTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM ad_requests WHERE id = $1 FOR UPDATE', [id])
    before = rows[0]
    if (!before) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
    if (version !== undefined && Number(version) !== Number(before.version)) {
      throw new HttpError(409, 'این درخواست هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }
    if (!['pending', 'needs_info'].includes(before.status)) {
      throw new HttpError(409, 'این درخواست قبلاً بررسی شده است', { code: 'already_reviewed' })
    }
    await client.query(
      `UPDATE ad_requests
          SET status = 'rejected', review_note = $2, rejection_reason = $3,
              reviewed_at = now(), reviewed_by = $4, version = version + 1, updated_at = now()
        WHERE id = $1`,
      [id, note, reason, request.authUser.id],
    )
    await recordAudit({
      client,
      request,
      action: 'request.reject',
      entityType: 'ad_request',
      entityId: id,
      before: { status: before.status },
      after: { status: 'rejected', reason: reason ?? null, note: note ?? null },
    })
    if (before.contact_email) {
      await enqueueNotification(client, {
        requestId: id,
        recipient: before.contact_email,
        template: 'request_rejected',
        payload: { title: before.title, reason: reason ?? null, note: note ?? null, publicToken: before.public_token },
      })
    }
  })
  return loadAdRequest(id)
}

async function needsInfoRequest({ id, note, version, request }) {
  let before
  await withTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM ad_requests WHERE id = $1 FOR UPDATE', [id])
    before = rows[0]
    if (!before) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
    if (version !== undefined && Number(version) !== Number(before.version)) {
      throw new HttpError(409, 'این درخواست هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }
    if (!['pending', 'needs_info'].includes(before.status)) {
      throw new HttpError(409, 'این درخواست قبلاً بررسی شده است', { code: 'already_reviewed' })
    }
    await client.query(
      `UPDATE ad_requests
          SET status = 'needs_info', review_note = $2, reviewed_at = now(),
              reviewed_by = $3, version = version + 1, updated_at = now()
        WHERE id = $1`,
      [id, note, request.authUser.id],
    )
    await recordAudit({
      client,
      request,
      action: 'request.needs_info',
      entityType: 'ad_request',
      entityId: id,
      before: { status: before.status },
      after: { status: 'needs_info', note },
    })
    if (before.contact_email) {
      await enqueueNotification(client, {
        requestId: id,
        recipient: before.contact_email,
        template: 'request_needs_info',
        payload: { title: before.title, note, publicToken: before.public_token },
      })
    }
  })
  return loadAdRequest(id)
}

// --- بازبینی آگهی‌های ثبت‌شده توسط کاربر ----------------------------------

// فقط این دو جدول از این مسیر بازبینی می‌شوند؛ نام جدول هرگز از ورودی نمی‌آید.
const LISTING_SOURCES = {
  classified: { table: 'classified_ads' },
  job: { table: 'job_ads' },
}

// یک شکل خروجی برای هر دو نوع آگهی؛ ستون‌های بی‌ربط NULL می‌مانند.
const LISTING_SELECT = `
  SELECT 'classified' AS kind, a.id, a.title, a.description, a.status, a.created_at,
         a.version, a.contact_name, a.contact_email, a.contact_phone,
         a.price_amount, a.price_type::text,
         a.duplicate_of, a.review_note, a.rejection_reason, a.reviewed_at,
         a.published_at, a.expires_at,
         c.name_fa AS category_label, l.name_fa AS city_label,
         NULL::text AS company_name, NULL::text AS employment_type,
         NULL::numeric AS salary_min, NULL::numeric AS salary_max,
         (SELECT i.url FROM classified_ad_images i
           WHERE i.ad_id = a.id ORDER BY i.sort_order LIMIT 1) AS image_url
    FROM classified_ads a
    JOIN classified_categories c ON c.id = a.category_id
    LEFT JOIN locations l ON l.id = a.location_id
  UNION ALL
  SELECT 'job', j.id, j.title, j.description, j.status, j.created_at,
         j.version, NULL::text, j.contact_email, j.contact_phone,
         NULL::numeric, NULL::text,
         j.duplicate_of, j.review_note, j.rejection_reason, j.reviewed_at,
         j.published_at, j.expires_at,
         c.name_fa, l.name_fa,
         j.company_name, j.employment_type::text,
         j.salary_min, j.salary_max,
         NULL::text
    FROM job_ads j
    JOIN job_categories c ON c.id = j.category_id
    LEFT JOIN locations l ON l.id = j.location_id
`

/** نوع آگهی فقط از این دو مقدار می‌آید؛ هر چیز دیگری ۴۲۲ با خطای همان فیلد. */
function listingKind(value) {
  const kind = String(value)
  if (!Object.prototype.hasOwnProperty.call(LISTING_SOURCES, kind)) {
    throw unprocessable({ kind: 'نوع آگهی معتبر نیست' })
  }
  return kind
}

async function loadListing(kind, id) {
  const { rows } = await query(
    `SELECT * FROM (${LISTING_SELECT}) t WHERE t.kind = $1 AND t.id = $2`,
    [kind, id],
  )
  if (!rows[0]) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
  return toAdminListing(rows[0])
}

async function approveListing({ kind, id, durationDays, version, request }) {
  const { table } = LISTING_SOURCES[kind]
  const reviewedBy = request.authUser.id

  await withTransaction(async (client) => {
    const { rows } = await client.query(`SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [id])
    const before = rows[0]
    if (!before) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
    if (version !== undefined && Number(version) !== Number(before.version)) {
      throw new HttpError(409, 'این آگهی هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }
    if (before.status !== 'pending_review') {
      throw new HttpError(409, 'این آگهی قبلاً بررسی شده است', { code: 'already_reviewed' })
    }

    await client.query(
      `UPDATE ${table}
          SET status = 'active', published_at = now(),
              expires_at = now() + ($2::int * interval '1 day'),
              reviewed_at = now(), reviewed_by = $3,
              version = version + 1, updated_at = now()
        WHERE id = $1`,
      [id, durationDays, reviewedBy],
    )

    await recordAudit({
      client,
      request,
      action: 'listing.approve',
      entityType: 'listing',
      entityId: id,
      before: { kind, status: before.status },
      after: { kind, status: 'active', durationDays },
    })

    if (before.contact_email) {
      await enqueueNotification(client, {
        requestId: null,
        recipient: before.contact_email,
        template: 'listing_approved',
        payload: { kind, title: before.title, publicToken: before.public_token },
      })
    }
  })

  const approvedListing = await loadListing(kind, id)
  const categoryTable = kind === 'job' ? 'job_categories' : 'classified_categories'
  const { rows: metaRows } = await query(
    `SELECT t.slug, c.slug AS category_slug, l.slug AS city_slug
       FROM ${table} t
       JOIN ${categoryTable} c ON c.id = t.category_id
       LEFT JOIN locations l ON l.id = t.location_id
      WHERE t.id = $1`,
    [id],
  )
  const meta = metaRows[0] ?? {}
  if (meta.slug) {
    await enqueuePushEvent({ query }, {
      entityType: kind,
      entityId: id,
      triggerKind: 'approve',
      channel: kind,
      categorySlug: meta.category_slug ?? null,
      citySlug: meta.city_slug ?? null,
      pushScope: 'category',
      title: kind === 'job' ? `آگهی کاری تازه: ${approvedListing.title}` : `آگهی متفرقه تازه: ${approvedListing.title}`,
      body: approvedListing.summary ?? approvedListing.description ?? approvedListing.title,
      targetUrl: kind === 'job' ? `/jobs/${meta.slug}` : `/classifieds/${meta.slug}`,
    })
  }
  return approvedListing
}

async function rejectListing({ kind, id, note, reason, version, request }) {
  const { table } = LISTING_SOURCES[kind]

  await withTransaction(async (client) => {
    const { rows } = await client.query(`SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [id])
    const before = rows[0]
    if (!before) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
    if (version !== undefined && Number(version) !== Number(before.version)) {
      throw new HttpError(409, 'این آگهی هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }
    if (before.status !== 'pending_review') {
      throw new HttpError(409, 'این آگهی قبلاً بررسی شده است', { code: 'already_reviewed' })
    }

    await client.query(
      `UPDATE ${table}
          SET status = 'rejected', review_note = $2, rejection_reason = $3,
              reviewed_at = now(), reviewed_by = $4,
              version = version + 1, updated_at = now()
        WHERE id = $1`,
      [id, note, reason, request.authUser.id],
    )

    await recordAudit({
      client,
      request,
      action: 'listing.reject',
      entityType: 'listing',
      entityId: id,
      before: { kind, status: before.status },
      after: { kind, status: 'rejected', reason, note },
    })

    if (before.contact_email) {
      await enqueueNotification(client, {
        requestId: null,
        recipient: before.contact_email,
        template: 'listing_rejected',
        payload: {
          kind,
          title: before.title,
          reason,
          note,
          publicToken: before.public_token,
        },
      })
    }
  })

  return loadListing(kind, id)
}

// --- کمک‌تابع‌های دایرکتوری کسب‌وکار --------------------------------------

const BUSINESS_SELECT = `
  co.id, co.slug, co.name, co.tagline, co.description,
  co.contact_email, co.contact_phone, co.website_url, co.logo_url,
  co.is_published, co.published_at, co.created_at, co.updated_at,
  co.category_id, c.name_fa AS category_name,
  co.location_id AS city_id, l.name_fa AS city_name
`

const BUSINESS_FROM = `
  FROM companies co
  LEFT JOIN business_categories c ON c.id = co.category_id
  LEFT JOIN locations l ON l.id = co.location_id
`

async function loadBusinessRow(id) {
  const { rows } = await query(`SELECT ${BUSINESS_SELECT} ${BUSINESS_FROM} WHERE co.id = $1`, [id])
  if (!rows[0]) throw new HttpError(404, 'این کسب‌وکار پیدا نشد', { code: 'not_found' })
  return rows[0]
}

async function loadBusiness(id) {
  return toAdminBusiness(await loadBusinessRow(id))
}

/** نام لاتین → slug؛ برای نام فارسی خالی است و یک شناسه یکتا جایگزین می‌شود. */
function slugifyBusinessName(value) {
  const ascii = String(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)

  return ascii || `business-${Date.now().toString(36)}`
}

/** برای slug خودکار، به‌جای خطا یک پسوند عددی اضافه می‌شود. */
async function uniqueBusinessSlug(base, excludeId = null) {
  const root = String(base).slice(0, 110)
  let candidate = root
  let suffix = 2

  for (;;) {
    const { rows } = await query(
      `SELECT 1 FROM companies WHERE slug = $1${excludeId ? ' AND id <> $2::bigint' : ''} LIMIT 1`,
      excludeId ? [candidate, excludeId] : [candidate],
    )
    if (!rows.length) return candidate
    candidate = `${root}-${suffix++}`.slice(0, 120)
  }
}

async function assertBusinessReferences({ categoryId, cityId }) {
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

// --- اخبار (همان ردیفی که /api/news از ویو published_news می‌خواند) ---------

// pending/rejected: صف بازبینی خبرهای ابزار خودکار (migration 051).
const NEWS_STATUSES = ['draft', 'pending', 'published', 'rejected', 'archived']

const NEWS_SELECT = `
  a.id, a.slug, a.title, a.summary, a.title_sv, a.excerpt_sv, a.body_sv, a.body, a.source_url,
  a.cover_image_url, a.image_alt,
  a.reading_time_minutes, a.status, a.published_at, a.created_at, a.updated_at,
  c.slug AS category_slug, c.name_fa AS category_name,
  s.slug AS source_slug, s.name AS source_name,
  a.external_id, a.source_name AS ingest_source_name, a.original_language, a.original_title,
  a.original_published_at, a.image_credit, a.review_note, a.reviewed_at,
  ic.name AS ingest_client_name
`

const NEWS_FROM = `
  FROM news_articles a
  JOIN news_categories c ON c.id = a.category_id
  LEFT JOIN news_sources s ON s.id = a.source_id
  LEFT JOIN news_ingest_clients ic ON ic.id = a.ingest_client_id
`

// «نسخهٔ سوئدی کامل» همان قاعدهٔ newsLocale/SSR/نقشهٔ سایت: هم تیتر و هم خلاصهٔ
// سوئدی باید بعد از trim پر باشند. همین یک شرط هم فیلتر تحریریه است و هم
// شمارش پوشش در داشبورد، تا سه جا یک تعریف داشته باشیم.
const NEWS_HAS_SWEDISH = `(nullif(btrim(a.title_sv), '') IS NOT NULL
  AND nullif(btrim(a.excerpt_sv), '') IS NOT NULL
  AND nullif(btrim(a.body_sv), '') IS NOT NULL)`

async function loadNewsRow(id) {
  const { rows } = await query(`SELECT ${NEWS_SELECT} ${NEWS_FROM} WHERE a.id = $1`, [id])
  if (!rows[0]) throw new HttpError(404, 'این خبر پیدا نشد', { code: 'not_found' })
  return rows[0]
}

async function loadNews(id) {
  return toAdminNews(await loadNewsRow(id))
}

/** عنوان لاتین → slug؛ برای عنوان فارسی یک شناسه یکتا جایگزین می‌شود. */
function slugifyNewsTitle(value) {
  const ascii = String(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)

  return ascii || `news-${Date.now().toString(36)}`
}

async function uniqueNewsSlug(base, excludeId = null) {
  const root = String(base).slice(0, 110)
  let candidate = root
  let suffix = 2

  for (;;) {
    const { rows } = await query(
      `SELECT 1 FROM news_articles WHERE slug = $1${excludeId ? ' AND id <> $2::bigint' : ''} LIMIT 1`,
      excludeId ? [candidate, excludeId] : [candidate],
    )
    if (!rows.length) return candidate
    candidate = `${root}-${suffix++}`.slice(0, 120)
  }
}

async function newsCategoryId(slug) {
  const { rows } = await query('SELECT id FROM news_categories WHERE slug = $1 AND is_active', [slug])
  if (!rows[0]) throw unprocessable({ categorySlug: 'دسته انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

async function newsSourceId(slug) {
  if (!slug) return null
  const { rows } = await query('SELECT id FROM news_sources WHERE slug = $1', [slug])
  if (!rows[0]) throw unprocessable({ sourceSlug: 'منبع انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

const nullableSlug = z
  .union([z.string(), z.null()])
  .transform((value) => (value ? sanitizePlainText(String(value)).toLowerCase() : null))
  .refine(
    (value) => value === null || (value.length <= 120 && SLUG_PATTERN.test(value)),
    'شناسه فقط با حروف لاتین کوچک، عدد و خط تیره مجاز است',
  )

const nullableIsoDate = z
  .union([z.string(), z.null()])
  .transform((value) => {
    if (value === null) return null
    const trimmed = String(value).trim()
    return trimmed === '' ? null : trimmed
  })
  .refine((value) => value === null || !Number.isNaN(Date.parse(value)), 'تاریخ معتبر نیست')
  .transform((value) => (value === null ? null : new Date(value).toISOString()))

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

const newsSchema = z.object({
  title: text(200).refine((value) => value.length >= 5, 'عنوان باید حداقل ۵ نویسه باشد'),
  slug: nullableSlug,
  categorySlug: z.string().trim().regex(SLUG_PATTERN, 'دسته خبر را انتخاب کنید'),
  sourceSlug: nullableSlug,
  sourceUrl: nullableUrl,
  summary: optionalText(500),
  // نسخهٔ سوئدی اختیاری؛ خالی یعنی خبر فقط فارسی است و /sv به فارسی می‌رود
  // (بدون ایندکس شدن). «کامل» یعنی هر سه فیلد سوئدی پر باشند؛ نیمه‌ترجمه در
  // API عمومی هیچ فیلد سوئدی نمی‌فرستد تا تیتر سوئدی با متن فارسی قاطی نشود.
  titleSv: optionalNullableText(200),
  excerptSv: optionalNullableText(500),
  // `.optional()` عمدی است: فرم‌های قدیمی/APIهایی که این فیلد را نمی‌فرستند
  // نباید ۴۲۲ بگیرند — خبر فقط فارسی هم حالت معتبر و پیش‌فرض است.
  bodySv: newsBodyField.optional(),
  // تصویر منتخب خبر: همان مسیری که از فرم آپلود شده (`/api/media/news/...`) یا
  // یک نشانی http(s). null یعنی خبر بدون تصویر و هیچ og:image/newsArticle.image
  // ساخته نمی‌شود — عکس ساختگی یا لوگو جای کاور نمی‌آید.
  // فیلد اختیاری است: کلید نبودنش یعنی «بدون تصویر» و همان null ذخیره می‌شود.
  coverImageUrl: nullableImageUrl.optional().transform((value) => value ?? null),
  // متن جانشین کاور: همان چیزی که در `alt` تصویر صفحه رندر می‌شود و صفحه‌خوان
  // می‌خواند. اختیاری در schema، ولی وقتی کاور هست الزامی است (قاعده در
  // `assertNewsPublishable`، نه اینجا، تا پیام خطا کنار همان فیلد بیاید).
  imageAlt: optionalNullableText(200),
  body: newsBodyField,
  readingTime: newsReadingTimeField,
  status: z.enum(NEWS_STATUSES),
  publishedAt: nullableIsoDate,
  sendPush: z.boolean().optional().default(false),
  pushScope: z.enum(['category', 'urgent']).optional().default('category'),
})

const newsPatchSchema = newsSchema.partial()

const newsQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  category: z.string().trim().regex(SLUG_PATTERN, 'شناسه دسته معتبر نیست').optional(),
  status: z.enum(NEWS_STATUSES).optional(),
  // فیلتر تحریریه: `yes` = ترجمهٔ کامل سوئدی دارد، `no` = هنوز ندارد.
  swedish: z.enum(['yes', 'no']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

/** انتشار بدون متن/خلاصه یعنی کارت و صفحه خبر خالی؛ همان‌جا رد می‌شود. */
function assertNewsPublishable({ status, body, summary }) {
  if (status !== 'published') return
  const fields = {}
  if (!body) fields.body = 'برای انتشار، متن خبر را وارد کنید'
  if (!summary) fields.summary = 'برای انتشار، خلاصه خبر را وارد کنید'
  if (Object.keys(fields).length) throw unprocessable(fields)
}

/**
 * کاور بدون متن جانشین یعنی تصویری که صفحه‌خوان نمی‌تواند توصیفش کند؛ همان
 * تصویر در og:image و image sitemap هم می‌رود، پس توضیحش بخشی از خود خبر است.
 * خبر بدون کاور همچنان معتبر است.
 */
function assertNewsImageAlt({ coverImageUrl, imageAlt }) {
  if (!coverImageUrl) return
  if (imageAlt && imageAlt.trim()) return
  throw unprocessable({
    imageAlt: 'برای تصویر کاور، متن جانشین (alt) را بنویسید؛ صفحه‌خوان و موتور جست‌وجو همین را می‌خوانند',
  })
}

// --- آگهی‌های کاری (همان ردیفی که /api/jobs از ویو active_job_ads می‌خواند) ---

const JOB_STATUSES = ['draft', 'pending_review', 'active', 'paused', 'expired', 'rejected']

// enum دیتابیس با اسلاگ فرانت هم‌نام نیست (full_time ↔ full-time).
// نگاشت دوطرفه: هر مقدار enum یک اسلاگ دارد و بالعکس؛ ستون NOT NULL است.
const DB_TO_JOB_TYPE = {
  full_time: 'full-time',
  part_time: 'part-time',
  remote: 'remote',
  internship: 'internship',
  temporary: 'temporary',
}

const JOB_TYPE_TO_DB = {
  'full-time': 'full_time',
  'part-time': 'part_time',
  remote: 'remote',
  internship: 'internship',
  temporary: 'temporary',
}

const JOB_SALARY_PERIODS = ['hour', 'month', 'year', 'total']

const JOB_SELECT = `
  j.id, j.slug, j.title, j.description, j.employment_type, j.is_remote,
  j.salary_min, j.salary_max, j.salary_currency, j.salary_period,
  j.company_name, j.contact_email, j.contact_phone, j.apply_url, j.status,
  j.published_at, j.expires_at, j.created_at, j.updated_at,
  c.slug AS category_slug, c.name_fa AS category_name,
  l.slug AS city_slug, l.name_fa AS city_name
`

const JOB_FROM = `
  FROM job_ads j
  JOIN job_categories c ON c.id = j.category_id
  LEFT JOIN locations l ON l.id = j.location_id
`

async function loadJobRow(id) {
  const { rows } = await query(`SELECT ${JOB_SELECT} ${JOB_FROM} WHERE j.id = $1`, [id])
  if (!rows[0]) throw new HttpError(404, 'این آگهی کاری پیدا نشد', { code: 'not_found' })
  return rows[0]
}

async function loadJob(id) {
  return toAdminJob(await loadJobRow(id))
}

/** عنوان لاتین → slug؛ برای عنوان فارسی یک شناسه یکتا جایگزین می‌شود. */
function slugifyJobTitle(value) {
  const ascii = String(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)

  return ascii || `job-${Date.now().toString(36)}`
}

async function uniqueJobSlug(base, excludeId = null) {
  const root = String(base).slice(0, 110)
  let candidate = root
  let suffix = 2

  for (;;) {
    const { rows } = await query(
      `SELECT 1 FROM job_ads WHERE slug = $1${excludeId ? ' AND id <> $2::bigint' : ''} LIMIT 1`,
      excludeId ? [candidate, excludeId] : [candidate],
    )
    if (!rows.length) return candidate
    candidate = `${root}-${suffix++}`.slice(0, 120)
  }
}

async function jobCategoryId(slug) {
  const { rows } = await query('SELECT id FROM job_categories WHERE slug = $1 AND is_active', [slug])
  if (!rows[0]) throw unprocessable({ categorySlug: 'دسته انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

async function jobCityId(slug) {
  if (!slug) return null
  const { rows } = await query('SELECT id FROM locations WHERE slug = $1 AND is_active', [slug])
  if (!rows[0]) throw unprocessable({ citySlug: 'شهر انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

const nullableMoney = z
  .union([z.number(), z.string(), z.null()])
  .transform((value) =>
    value === null || String(value).trim() === '' ? null : Number(value),
  )
  .refine(
    (value) => value === null || (Number.isFinite(value) && value >= 0 && value <= 100_000_000),
    'مبلغ باید عددی نامنفی باشد',
  )

const nullableEmailAddress = z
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

const nullableJobSalaryPeriod = z
  .union([z.string(), z.null()])
  .transform((value) => (value ? String(value) : null))
  .refine(
    (value) => value === null || JOB_SALARY_PERIODS.includes(value),
    'دوره پرداخت معتبر نیست',
  )

// یک خط خالی، پاراگراف را در خروجی عمومی جدا می‌کند؛ فاصله‌ها حفظ می‌شوند.
const jobDescriptionField = z
  .union([z.string(), z.null()])
  .transform((value) => sanitizePlainText(value))
  .refine((value) => value.length >= 10, 'توضیحات باید حداقل ۱۰ نویسه باشد')
  .refine((value) => value.length <= 20000, 'حداکثر ۲۰۰۰۰ نویسه مجاز است')

const jobSchema = z.object({
  title: text(120).refine((value) => value.length >= 3, 'عنوان باید حداقل ۳ نویسه باشد'),
  slug: nullableSlug,
  categorySlug: z.string().trim().regex(SLUG_PATTERN, 'دسته شغلی را انتخاب کنید'),
  citySlug: nullableSlug,
  employmentType: z.enum(Object.keys(JOB_TYPE_TO_DB), { error: 'نوع همکاری معتبر نیست' }),
  companyName: text(120).refine((value) => value.length >= 2, 'نام کارفرما باید حداقل ۲ نویسه باشد'),
  description: jobDescriptionField,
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
  applyUrl: nullableUrl,
  status: z.enum(JOB_STATUSES),
  publishedAt: nullableIsoDate,
  expiresAt: nullableIsoDate,
  sendPush: z.boolean().optional().default(false),
})

const jobPatchSchema = jobSchema.partial()

const jobQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  category: z.string().trim().regex(SLUG_PATTERN, 'شناسه دسته معتبر نیست').optional(),
  status: z.enum(JOB_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

/** آگهی منتشرشده بدون راه تماس در سایت دیده می‌شود اما قابل پیگیری نیست. */
function assertJobPublishable({ status, contactEmail, applyUrl, salaryMin, salaryMax, publishedAt, expiresAt }) {
  const fields = {}

  if (status !== 'draft' && !contactEmail && !applyUrl) {
    fields.contactEmail = 'برای انتشار، ایمیل تماس یا نشانی درخواست را وارد کنید'
  }
  if (salaryMin !== null && salaryMax !== null && salaryMin > salaryMax) {
    fields.salaryMin = 'حداقل حقوق نباید بیشتر از حداکثر باشد'
  }
  if (publishedAt && expiresAt && Date.parse(expiresAt) <= Date.parse(publishedAt)) {
    fields.expiresAt = 'تاریخ انقضا باید بعد از تاریخ انتشار باشد'
  }

  if (Object.keys(fields).length) throw unprocessable(fields)
}

// --- آگهی‌های متفرقه (همان ردیفی که /api/classifieds از ویو active_classified_ads می‌خواند) ---

const CLASSIFIED_STATUSES = ['draft', 'pending_review', 'active', 'paused', 'expired', 'rejected']
const CLASSIFIED_PRICE_TYPES = ['fixed', 'negotiable', 'free', 'per_month']

const CLASSIFIED_SELECT = `
  a.id, a.slug, a.title, a.description,
  a.price_amount, a.price_type, a.currency,
  a.contact_name, a.contact_email, a.contact_phone,
  a.status, a.published_at, a.expires_at, a.created_at, a.updated_at,
  c.slug AS category_slug, c.name_fa AS category_name,
  l.slug AS city_slug, l.name_fa AS city_name
`

const CLASSIFIED_FROM = `
  FROM classified_ads a
  JOIN classified_categories c ON c.id = a.category_id
  LEFT JOIN locations l ON l.id = a.location_id
`

async function loadClassifiedRow(id) {
  const { rows } = await query(`SELECT ${CLASSIFIED_SELECT} ${CLASSIFIED_FROM} WHERE a.id = $1`, [id])
  if (!rows[0]) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
  return rows[0]
}

async function loadClassified(id) {
  return toAdminClassified(await loadClassifiedRow(id))
}

/** عنوان لاتین → slug؛ برای عنوان فارسی یک شناسه یکتا جایگزین می‌شود. */
function slugifyClassifiedTitle(value) {
  const ascii = String(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)

  return ascii || `ad-${Date.now().toString(36)}`
}

async function uniqueClassifiedSlug(base, excludeId = null) {
  const root = String(base).slice(0, 110)
  let candidate = root
  let suffix = 2

  for (;;) {
    const { rows } = await query(
      `SELECT 1 FROM classified_ads WHERE slug = $1${excludeId ? ' AND id <> $2::bigint' : ''} LIMIT 1`,
      excludeId ? [candidate, excludeId] : [candidate],
    )
    if (!rows.length) return candidate
    candidate = `${root}-${suffix++}`.slice(0, 120)
  }
}

async function classifiedCategoryId(slug) {
  const { rows } = await query(
    'SELECT id FROM classified_categories WHERE slug = $1 AND is_active',
    [slug],
  )
  if (!rows[0]) throw unprocessable({ categorySlug: 'دسته انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

async function classifiedCityId(slug) {
  if (!slug) return null
  const { rows } = await query('SELECT id FROM locations WHERE slug = $1 AND is_active', [slug])
  if (!rows[0]) throw unprocessable({ citySlug: 'شهر انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

// فیلدهای متنی اختیاری فرم پنل ممکن است null بفرستند؛ رشته خالی هم null است.
const nullableOptionalText = (max) =>
  z
    .union([z.string(), z.null()])
    .transform((value) => (value === null ? '' : sanitizePlainText(value)))
    .refine((value) => value.length <= max, `حداکثر ${max} نویسه مجاز است`)
    .transform((value) => (value.length ? value : null))

const classifiedDescriptionField = z
  .union([z.string(), z.null()])
  .transform((value) => sanitizePlainText(value))
  .refine((value) => value.length >= 10, 'توضیحات باید حداقل ۱۰ نویسه باشد')
  .refine((value) => value.length <= 20000, 'حداکثر ۲۰۰۰۰ نویسه مجاز است')

const classifiedSchema = z.object({
  title: text(120).refine((value) => value.length >= 3, 'عنوان باید حداقل ۳ نویسه باشد'),
  slug: nullableSlug,
  categorySlug: z.string().trim().regex(SLUG_PATTERN, 'دسته آگهی را انتخاب کنید'),
  citySlug: nullableSlug,
  description: classifiedDescriptionField,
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

const classifiedPatchSchema = classifiedSchema.partial()

const classifiedQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  category: z.string().trim().regex(SLUG_PATTERN, 'شناسه دسته معتبر نیست').optional(),
  status: z.enum(CLASSIFIED_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

/** قیدهای DB پیش از رسیدن به آن‌جا با خطای فیلدی بررسی می‌شوند. */
function assertClassifiedPublishable({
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

export async function adminRoutes(app) {
  app.addHook('onSend', async (_request, reply) => {
    // داده مدیریتی هرگز نباید در مرورگر/پروکسی کش شود.
    reply.header('Cache-Control', 'no-store')
  })

  // توکن double-submit: مرورگر کوکی خواندنی را می‌فرستد و پنل همان مقدار را در
  // هدر می‌گذارد؛ درخواست بدون هدر (یا با هدر ناهمخوان) رد می‌شود.
  app.addHook('preHandler', async (request) => {
    if (SAFE_METHODS.has(request.method)) return
    if (!isBrowserRequest(request)) return
    if (!csrfTokenIsValid(request)) {
      throw new HttpError(403, 'توکن ضد CSRF نامعتبر است؛ صفحه را دوباره بارگذاری کنید', {
        code: 'csrf_token_invalid',
      })
    }
  })

  // پنل برای admin و moderator باز است؛ moderator فقط دامنه بازبینی صف را دارد
  // (allowlist در lib/adminPolicy.js) و بقیه مسیرها فقط admin.
  app.addHook('preHandler', requireRole('admin', 'moderator', 'finance'))
  app.addHook('preHandler', async (request) => assertAdminScope(request))

  // صف بازبینی خبرهای خودکار و کلیدهای ابزار دریافت خبر (فقط admin).
  await newsReviewRoutes(app, { loadNews, loadNewsRow, assertNewsPublishable, assertNewsImageAlt })

  app.get('/stats', async (request) => {
    const role = request.authUser?.role ?? 'member'
    const isAdmin = role === 'admin'
    const isModerator = role === 'moderator'
    const isFinance = role === 'finance'

    const { rows } = await query(
      `SELECT
         (SELECT count(*) FROM news_articles WHERE status = 'published')::int AS news,
         (SELECT count(*) FROM news_articles a
           WHERE a.status = 'published' AND ${NEWS_HAS_SWEDISH})::int AS news_swedish,
         (SELECT count(*) FROM job_ads WHERE status = 'active')::int AS jobs,
         (SELECT count(*) FROM classified_ads WHERE status = 'active')::int AS classifieds,
         (SELECT count(*) FROM active_ad_creatives)::int AS live_ads,
         (SELECT count(*) FROM advertisers)::int AS advertisers,
         (SELECT count(*) FROM ad_campaigns WHERE status = 'active')::int AS active_campaigns,
         (SELECT count(*) FROM ad_impressions WHERE occurred_at >= now() - interval '30 days')::int AS impressions_30d,
         (SELECT count(*) FROM ad_clicks WHERE occurred_at >= now() - interval '30 days')::int AS clicks_30d,
         (SELECT count(*) FROM ad_requests WHERE status IN ('pending', 'needs_info'))::int AS open_ad_requests,
         ((SELECT count(*) FROM job_ads WHERE status = 'pending_review')
           + (SELECT count(*) FROM classified_ads WHERE status = 'pending_review'))::int AS pending_listings,
         (SELECT count(*) FROM content_reports WHERE status = 'open')::int AS open_reports,
         (SELECT count(*) FROM news_articles WHERE status = 'pending')::int AS pending_news,
         (SELECT count(*) FROM notification_outbox WHERE status = 'failed')::int AS failed_emails`,
    )
    const row = rows[0]

    const { rows: placementRows } = await query(
      `SELECT p.id, p.code, p.label_fa, p.max_items, p.is_active,
              (SELECT count(*)::int
                 FROM ad_creative_placements cpl
                 JOIN active_ad_creatives cr ON cr.id = cpl.creative_id
                WHERE cpl.placement_id = p.id) AS live_ads,
              (SELECT count(*)::int FROM ad_creative_placements cpl WHERE cpl.placement_id = p.id) AS total_ads,
              COALESCE(
                (SELECT jsonb_object_agg(r.type::text, jsonb_build_object(
                          'aspectRatio', r.aspect_ratio,
                          'minWidth', r.min_width,
                          'minHeight', r.min_height,
                          'tolerance', r.tolerance))
                   FROM ad_placement_image_rules r
                  WHERE r.placement_id = p.id),
                '{}'::jsonb
              ) AS image_rules
            FROM ad_placements p
              ORDER BY p.id`,
    )

    const impressions = isAdmin || isFinance ? Number(row.impressions_30d) : 0
    const clicks = isAdmin || isFinance ? Number(row.clicks_30d) : 0

    return {
      counts: {
        news: isAdmin ? Number(row.news) : 0,
        newsSwedish: isAdmin ? Number(row.news_swedish) : 0,
        jobs: isAdmin || isModerator ? Number(row.jobs) : 0,
        classifieds: isAdmin || isModerator ? Number(row.classifieds) : 0,
        liveAds: isAdmin || isFinance ? Number(row.live_ads) : 0,
        advertisers: isAdmin || isFinance ? Number(row.advertisers) : 0,
        activeCampaigns: isAdmin || isFinance ? Number(row.active_campaigns) : 0,
      },
      events: {
        impressions30d: impressions,
        clicks30d: clicks,
        ctr: ctrPercent(impressions, clicks),
      },
      attention: {
        adRequests: isAdmin || isModerator ? Number(row.open_ad_requests) : 0,
        listings: isAdmin || isModerator ? Number(row.pending_listings) : 0,
        contentReports: isAdmin || isModerator ? Number(row.open_reports) : 0,
        pendingNews: isAdmin ? Number(row.pending_news) : 0,
        failedEmails: isAdmin ? Number(row.failed_emails) : 0,
      },
      placements: isAdmin || isFinance ? placementRows.map(toAdminPlacement) : [],
    }
  })

  // --- زمان‌بندی پایدار و چرخه عمر پارتیشن‌ها -------------------------------
  // وضعیت واقعی jobها از جدول `scheduled_jobs` خوانده می‌شود؛ اگر هیچ اجرایی
  // دیرتر از دو دوره نیامده باشد، `lastFinishedAt` همان سیگنال است.
  app.get('/maintenance', async () => {
    const [{ rows: jobs }, { rows: partitions }] = await Promise.all([
      query(
        `SELECT name, interval_seconds, enabled, next_run_at, last_started_at,
                last_finished_at, last_status, last_duration_ms, last_error,
                locked_until, locked_by
           FROM scheduled_jobs
          ORDER BY name`,
      ),
      query('SELECT month, impressions_exists, clicks_exists, has_stats FROM ad_event_partition_status()'),
    ])

    return {
      scheduler: {
        tickMs: config.maintenance.schedulerTickMs,
        leaseSeconds: config.maintenance.schedulerLeaseSeconds,
      },
      jobs: jobs.map((row) => ({
        name: row.name,
        intervalSeconds: Number(row.interval_seconds),
        enabled: row.enabled,
        nextRunAt: row.next_run_at,
        lastStartedAt: row.last_started_at,
        lastFinishedAt: row.last_finished_at,
        lastStatus: row.last_status,
        lastDurationMs: row.last_duration_ms === null ? null : Number(row.last_duration_ms),
        lastError: row.last_error,
        lockedUntil: row.locked_until,
        lockedBy: row.locked_by,
      })),
      partitions: {
        retentionDays: config.maintenance.adEventRetentionDays,
        monthsAhead: config.maintenance.partitionMonthsAhead,
        months: partitions.map((row) => ({
          month: row.month,
          impressions: row.impressions_exists,
          clicks: row.clicks_exists,
          hasStats: row.has_stats,
        })),
      },
    }
  })

  // --- آگهی‌ها (creative) ---------------------------------------------------

  app.get('/ads', async (request) => {
    const filters = parseQuery(adsQuerySchema, {
      q: pickString(request.query.q),
      placement: pickString(request.query.placement),
      state: pickString(request.query.state),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const params = []
    const conditions = []

    if (filters.q) {
      params.push(`%${filters.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(cr.title ILIKE $${params.length} ESCAPE '\\' OR cr.sponsor ILIKE $${params.length} ESCAPE '\\' OR cp.name ILIKE $${params.length} ESCAPE '\\')`,
      )
    }
    if (filters.placement) {
      params.push(filters.placement)
      conditions.push(
        `EXISTS (
           SELECT 1
             FROM ad_creative_placements cpl
             JOIN ad_placements p ON p.id = cpl.placement_id
            WHERE cpl.creative_id = cr.id AND p.code = $${params.length}
         )`,
      )
    }
    if (filters.state === 'archived') {
      conditions.push('cr.deleted_at IS NOT NULL')
    } else {
      conditions.push('cr.deleted_at IS NULL')
      if (filters.state) {
        params.push(filters.state)
        conditions.push(`${AD_STATE_SQL} = $${params.length}`)
      }
    }

    // هر دو حالت state (آرشیو/غیرآرشیو) حداقل یک شرط اضافه می‌کنند.
    const where = `WHERE ${conditions.join(' AND ')}`

    const { rows: countRows } = await query(
      `SELECT count(*)::int AS total
         FROM ad_creatives cr
         JOIN ad_campaigns cp ON cp.id = cr.campaign_id
        ${where}`,
      params,
    )

    const listParams = [...params, filters.limit, filters.offset]
    const { rows } = await query(
      `SELECT ${AD_SELECT},
              COALESCE(
                array_agg(p.code ORDER BY p.code) FILTER (WHERE p.code IS NOT NULL),
                '{}'
              ) AS placement_codes,
              COALESCE(
                (SELECT array_agg(wp.code ORDER BY wp.code)
                   FROM ad_placement_waitlist w
                   JOIN ad_placements wp ON wp.id = w.placement_id
                  WHERE w.creative_id = cr.id AND w.status = 'waiting'),
                '{}'
              ) AS waitlisted_codes
         FROM ad_creatives cr
         JOIN ad_campaigns cp ON cp.id = cr.campaign_id
         JOIN advertisers a ON a.id = cp.advertiser_id
         LEFT JOIN ad_creative_placements cpl ON cpl.creative_id = cr.id
         LEFT JOIN ad_placements p ON p.id = cpl.placement_id
        ${where}
        GROUP BY cr.id, cp.id, a.id
        ORDER BY cr.priority DESC, cr.updated_at DESC, cr.id DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return {
      items: rows.map(toAdminAd),
      total: Number(countRows[0].total),
      limit: filters.limit,
      offset: filters.offset,
    }
  })

  // پیش‌بررسی ظرفیت برای فرم «آگهی جدید»: بدون این مسیر، ادمین فقط بعد از
  // ذخیره می‌فهمید که جایگاه در بازه کمپین پر است.
  app.get('/ads/availability', async (request) => {
    const campaignId = pickString(request.query.campaignId)
    if (!campaignId || !ID_PATTERN.test(campaignId)) {
      throw unprocessable({ campaignId: 'کمپین معتبر نیست' })
    }
    const { rows } = await query(
      'SELECT id, name, starts_at, ends_at FROM ad_campaigns WHERE id = $1',
      [campaignId],
    )
    const campaign = rows[0]
    if (!campaign) throw new HttpError(404, 'این کمپین پیدا نشد', { code: 'not_found' })

    const { rows: placements } = await query(
      'SELECT id, code, label_fa, max_items, allowed_types FROM ad_placements ORDER BY id',
    )
    const availability = await withTransaction((client) =>
      placementAvailability(client, placements, campaign.starts_at, campaign.ends_at),
    )

    return {
      campaignId: String(campaign.id),
      startsAt: campaign.starts_at,
      endsAt: campaign.ends_at,
      placements: availability.map((placement) => ({
        code: placement.code,
        label: placement.label_fa,
        maxItems: placement.maxItems,
        booked: placement.booked,
        full: placement.full,
      })),
    }
  })

  app.post('/ads', async (request, reply) => {
    const data = parseBody(creativeSchema, request.body)
    assertCreativeConsistent(data)

    const created = await withTransaction(async (client) => {
      const campaign = await client.query(
        'SELECT id, starts_at, ends_at FROM ad_campaigns WHERE id = $1',
        [data.campaignId],
      )
      if (!campaign.rows[0]) throw unprocessable({ campaignId: 'کمپین انتخاب‌شده وجود ندارد' })

      const placements = await resolvePlacementIds(client, data.placementCodes)
      const formatError = placementFormatError(placements, data.type)
      if (formatError) throw unprocessable({ placementCodes: formatError })

      const imageRules = await loadPlacementImageRules(
        client,
        placements.map((placement) => placement.id),
      )
      assertCreativeImageFits(placements, imageRules, data.type, data)

      // قاعده محصول: هرگز جایگاهی که در بازه کمپین پر است بی‌صدا فروخته نشود.
      // یا خطای روشن با فهرست جایگاه‌های پر، یا ثبت در صف انتظار.
      const availability = await placementAvailability(
        client,
        placements,
        campaign.rows[0].starts_at,
        campaign.rows[0].ends_at,
      )
      const full = data.isActive ? availability.filter((placement) => placement.full) : []
      if (full.length && !data.queue) {
        const labels = full.map((placement) => `«${placement.label_fa}»`).join('، ')
        throw new HttpError(
          409,
          `ظرفیت ${labels} در بازه این کمپین پر است. جایگاه دیگری انتخاب کنید، بازه را عوض کنید یا آگهی را به صف انتظار بسپارید.`,
          {
            code: 'placement_full',
            fields: { placementCodes: 'ظرفیت این جایگاه در بازه کمپین پر است' },
          },
        )
      }
      const available = availability.filter((placement) => !full.includes(placement))
      const queued = availability.filter((placement) => full.includes(placement))

      const values = dbCreativeValues(data)

      const { rows } = await client.query(
        `INSERT INTO ad_creatives
           (campaign_id, type, title, description, sponsor,
            image_url, image_width, image_height, target_url, cta_label, priority, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING id`,
        [
          data.campaignId,
          values.type,
          values.title,
          values.description,
          values.sponsor,
          values.imageUrl,
          values.imageWidth,
          values.imageHeight,
          values.targetUrl,
          values.ctaLabel,
          data.priority,
          data.isActive,
        ],
      )

      if (available.length) await insertPlacements(client, rows[0].id, available)
      for (const placement of queued) {
        await client.query(
          `INSERT INTO ad_placement_waitlist (creative_id, placement_id, campaign_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (creative_id, placement_id) DO NOTHING`,
          [rows[0].id, placement.id, data.campaignId],
        )
      }
      await recordAudit({
        client,
        request,
        action: 'ad.create',
        entityType: 'ad',
        entityId: rows[0].id,
        after: {
          ...data,
          queuedPlacements: queued.map((placement) => placement.code),
        },
      })
      return rows[0].id
    })

    return reply.code(201).send(await loadAd(created))
  })

  app.patch('/ads/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadAd(id)
    if (current.deletedAt) {
      throw new HttpError(409, 'این آگهی آرشیو شده است؛ اول آن را بازیابی کنید', { code: 'ad_archived' })
    }
    const raw = request.body ?? {}
    // «کلید نیامده» با «کلید آمده و خالی» فرق دارد؛ برای پاک‌کردن یک فیلد
    // کلاینت باید صریحاً null بفرستد. hasOwnProperty همین را ممکن می‌کند.
    const has = (key) => Object.prototype.hasOwnProperty.call(raw, key)
    const patch = parseBody(creativePatchSchema, raw)
    if (Number(patch.version) !== Number(current.version)) {
      throw new HttpError(409, 'این آگهی هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
        fields: { version: 'نسخه آگهی قدیمی است' },
      })
    }

    // فیلدهای نیامده با مقدار فعلی پر می‌شوند تا قواعد وابسته به هم درست بررسی شوند.
    const merged = {
      type: has('type') ? patch.type : current.type,
      title: has('title') ? patch.title : current.title || null,
      description: has('description') ? patch.description : current.description || null,
      sponsor: has('sponsor') ? patch.sponsor : current.sponsor || null,
      imageUrl: has('imageUrl') ? patch.imageUrl : current.imageUrl || null,
      imageWidth: has('imageWidth') ? patch.imageWidth : current.imageWidth || null,
      imageHeight: has('imageHeight') ? patch.imageHeight : current.imageHeight || null,
      targetUrl: has('targetUrl') ? patch.targetUrl : current.targetUrl,
      ctaLabel: has('ctaLabel') ? patch.ctaLabel : current.ctaLabel || null,
      priority: has('priority') ? patch.priority : current.priority,
      isActive: has('isActive') ? patch.isActive : current.isActive,
      placementCodes: has('placementCodes') ? patch.placementCodes : current.placements,
    }

    assertCreativeConsistent(merged)
    const values = dbCreativeValues(merged)

    // Grandfathering: تصویر آگهی‌های موجود که قاعده‌های تازه را رد می‌کنند با
    // ویرایش‌های نامرتبط (عنوان/مبلغ/فعال‌سازی) مسدود نمی‌شوند؛ گیت تصویر فقط
    // وقتی اعمال می‌شود که خود تصویر/قالب/جایگاه در همین درخواست عوض شود.
    const touchesImage = ['type', 'imageUrl', 'imageWidth', 'imageHeight', 'placementCodes'].some(
      has,
    )

    await withTransaction(async (client) => {
      // سازگاری با جایگاه‌های نهایی بررسی می‌شود، نه فقط وقتی جایگاه عوض شده؛
      // ممکن است فقط قالب تغییر کرده باشد.
      const placements = await resolvePlacementIds(client, merged.placementCodes)
      const formatError = placementFormatError(placements, merged.type)
      if (formatError) throw unprocessable({ placementCodes: formatError })

      if (touchesImage) {
        const imageRules = await loadPlacementImageRules(
          client,
          placements.map((placement) => placement.id),
        )
        assertCreativeImageFits(placements, imageRules, merged.type, merged)
      }

      const updated = await client.query(
        `UPDATE ad_creatives
            SET type = $2, title = $3, description = $4, sponsor = $5,
                image_url = $6, image_width = $7, image_height = $8,
                target_url = $9, cta_label = $10, priority = $11, is_active = $12,
                version = version + 1, updated_at = now()
          WHERE id = $1 AND version = $13`,
        [
          id,
          values.type,
          values.title,
          values.description,
          values.sponsor,
          values.imageUrl,
          values.imageWidth,
          values.imageHeight,
          values.targetUrl,
          values.ctaLabel,
          merged.priority,
          merged.isActive,
          current.version,
        ],
      )
      if (!updated.rowCount) {
        throw new HttpError(409, 'این آگهی هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
          code: 'stale_version',
        })
      }

      if (has('placementCodes')) {
        await client.query('DELETE FROM ad_creative_placements WHERE creative_id = $1', [id])
        await insertPlacements(client, id, placements)
      }

      await recordAudit({
        client,
        request,
        action: 'ad.update',
        entityType: 'ad',
        entityId: id,
        before: current,
        after: merged,
      })
    })

    return loadAd(id)
  })

  app.delete('/ads/:id', async (request) => {
    const id = parseId(request.params.id)
    const before = await loadAd(id).catch(() => null)
    if (!before) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'ad_not_found' })
    const { rowCount } = await query(
      `UPDATE ad_creatives
          SET deleted_at = now(), is_active = false, version = version + 1, updated_at = now()
        WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    )
    if (!rowCount) throw new HttpError(409, 'این آگهی قبلاً آرشیو شده است', { code: 'already_archived' })
    await recordAudit({
      request,
      action: 'ad.archive',
      entityType: 'ad',
      entityId: id,
      before,
      after: { deletedAt: new Date().toISOString(), isActive: false },
    })
    return { ok: true }
  })

  app.post('/ads/:id/restore', async (request) => {
    const id = parseId(request.params.id)
    const before = await loadAd(id).catch(() => null)
    if (!before) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'ad_not_found' })
    if (!before.deletedAt) throw new HttpError(409, 'این آگهی آرشیو نشده است', { code: 'not_archived' })

    await query(
      `UPDATE ad_creatives
          SET deleted_at = NULL, is_active = true, version = version + 1, updated_at = now()
        WHERE id = $1 AND deleted_at IS NOT NULL`,
      [id],
    )
    await recordAudit({
      request,
      action: 'ad.restore',
      entityType: 'ad',
      entityId: id,
      before,
      after: { deletedAt: null, isActive: true },
    })
    return loadAd(id)
  })

  // --- جایگاه‌ها ------------------------------------------------------------

  app.get('/placements', async () => {
    const { rows } = await query(
      `SELECT p.id, p.code, p.label_fa, p.max_items, p.is_active,
              (SELECT count(*)::int
                 FROM ad_creative_placements cpl
                 JOIN active_ad_creatives cr ON cr.id = cpl.creative_id
                WHERE cpl.placement_id = p.id) AS live_ads,
              (SELECT count(*)::int FROM ad_creative_placements cpl WHERE cpl.placement_id = p.id) AS total_ads,
              COALESCE(
                (SELECT jsonb_object_agg(r.type::text, jsonb_build_object(
                          'aspectRatio', r.aspect_ratio,
                          'minWidth', r.min_width,
                          'minHeight', r.min_height,
                          'tolerance', r.tolerance))
                   FROM ad_placement_image_rules r
                  WHERE r.placement_id = p.id),
                '{}'::jsonb
              ) AS image_rules
         FROM ad_placements p
        ORDER BY p.id`,
    )
    return rows.map(toAdminPlacement)
  })

  // --- پیش‌بینی ظرفیت جایگاه‌ها (تقویم روزانه) ------------------------------
  // قبل از تأیید/زمان‌بندی، بازبین می‌بیند هر جایگاه در روزهای آینده چقدر پر است؛
  // این جای آزمون‌وخطای ۴۰۹ placement_full را می‌گیرد.

  const capacityRangeSchema = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'تاریخ شروع معتبر نیست').optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'تاریخ پایان معتبر نیست').optional(),
  })

  const CAPACITY_MAX_DAYS = 92
  const CAPACITY_DEFAULT_DAYS = 30

  app.get('/placements/capacity', async (request) => {
    const range = parseQuery(capacityRangeSchema, {
      from: pickString(request.query.from),
      to: pickString(request.query.to),
    })

    const from = range.from ?? new Date().toISOString().slice(0, 10)
    const fromDate = new Date(`${from}T00:00:00Z`)
    if (Number.isNaN(fromDate.getTime())) throw unprocessable({ from: 'تاریخ شروع معتبر نیست' })
    const to =
      range.to ?? new Date(fromDate.getTime() + (CAPACITY_DEFAULT_DAYS - 1) * 86_400_000).toISOString().slice(0, 10)
    const toDate = new Date(`${to}T00:00:00Z`)
    if (Number.isNaN(toDate.getTime())) throw unprocessable({ to: 'تاریخ پایان معتبر نیست' })
    if (toDate < fromDate) throw unprocessable({ to: 'پایان بازه نباید قبل از شروع باشد' })

    const spanDays = Math.round((toDate.getTime() - fromDate.getTime()) / 86_400_000) + 1
    if (spanDays > CAPACITY_MAX_DAYS) {
      throw unprocessable({ to: `بازه حداکثر ${CAPACITY_MAX_DAYS} روز است` })
    }

    const { rows } = await query(
      `SELECT p.code, p.label_fa, p.max_items, p.is_active, (d.day::date)::text AS day,
              (SELECT count(*)::int
                 FROM ad_creative_placements cpl
                 JOIN ad_creatives cr ON cr.id = cpl.creative_id
                 JOIN ad_campaigns cp ON cp.id = cr.campaign_id
                WHERE cpl.placement_id = p.id
                  AND cr.is_active
                  AND cr.deleted_at IS NULL
                  AND cp.status = 'active'
                  AND cp.starts_at < (((d.day::date + 1)::timestamp) AT TIME ZONE 'UTC')
                  AND cp.ends_at > ((d.day::date::timestamp) AT TIME ZONE 'UTC')) AS booked
         FROM ad_placements p
         CROSS JOIN generate_series($1::date, $2::date, '1 day') AS d(day)
        ORDER BY p.id, d.day`,
      [from, to],
    )

    const byCode = new Map()
    for (const row of rows) {
      let entry = byCode.get(row.code)
      if (!entry) {
        entry = {
          code: row.code,
          label: row.label_fa,
          maxItems: Number(row.max_items),
          isActive: row.is_active,
          peakBooked: 0,
          fullDays: 0,
          days: [],
        }
        byCode.set(row.code, entry)
      }
      const booked = Number(row.booked)
      const full = booked >= entry.maxItems
      entry.days.push({ date: row.day, booked, full })
      entry.peakBooked = Math.max(entry.peakBooked, booked)
      if (full) entry.fullDays += 1
    }

    return { from, to, days: spanDays, placements: [...byCode.values()] }
  })

  // تقویم ۳۰ روزه جایگاه‌ها: هر کمپین فعال یک نوار روی جایگاه خودش دارد.
  // تصمیم «کجا جا هست» را از ذهن ادمین به یک نگاه منتقل می‌کند.
  app.get('/placements/calendar', async (request) => {
    const from = pickString(request.query.from) ?? new Date().toISOString().slice(0, 10)
    const fromDate = new Date(`${from}T00:00:00Z`)
    if (Number.isNaN(fromDate.getTime())) throw unprocessable({ from: 'تاریخ شروع معتبر نیست' })
    const to =
      pickString(request.query.to) ??
      new Date(fromDate.getTime() + 29 * 86_400_000).toISOString().slice(0, 10)
    const toDate = new Date(`${to}T00:00:00Z`)
    if (Number.isNaN(toDate.getTime())) throw unprocessable({ to: 'تاریخ پایان معتبر نیست' })
    const spanDays = Math.round((toDate.getTime() - fromDate.getTime()) / 86_400_000) + 1
    if (spanDays < 1 || spanDays > 92) throw unprocessable({ to: 'بازه باید بین ۱ تا ۹۲ روز باشد' })

    const [{ rows: placements }, { rows: bars }] = await Promise.all([
      query('SELECT code, label_fa, max_items FROM ad_placements ORDER BY id'),
      query(
        `SELECT p.code, cp.id AS campaign_id, cp.name, cp.starts_at, cp.ends_at,
                a.name AS advertiser_name, cr.id AS creative_id, cr.title
           FROM ad_placements p
           JOIN ad_creative_placements cpl ON cpl.placement_id = p.id
           JOIN ad_creatives cr ON cr.id = cpl.creative_id
                               AND cr.is_active AND cr.deleted_at IS NULL
           JOIN ad_campaigns cp ON cp.id = cr.campaign_id AND cp.status = 'active'
           JOIN advertisers a ON a.id = cp.advertiser_id
          WHERE cp.starts_at < ($2::date + 1)
            AND cp.ends_at > $1::date
          ORDER BY p.id, cp.starts_at, cr.id`,
        [from, to],
      ),
    ])

    return {
      from,
      to,
      days: spanDays,
      placements: placements.map((placement) => ({
        code: placement.code,
        label: placement.label_fa,
        maxItems: Number(placement.max_items),
        bars: bars
          .filter((bar) => bar.code === placement.code)
          .map((bar) => ({
            campaignId: String(bar.campaign_id),
            creativeId: String(bar.creative_id),
            name: bar.name,
            title: bar.title ?? '',
            advertiserName: bar.advertiser_name,
            startsAt: bar.starts_at,
            endsAt: bar.ends_at,
          })),
      })),
    }
  })

  app.patch('/placements/:code', async (request) => {
    const code = String(request.params.code)
    if (!SLUG_PATTERN.test(code)) throw new HttpError(404, 'این جایگاه پیدا نشد', { code: 'not_found' })

    const data = parseBody(placementPatchSchema, request.body)

    const hasBasePrice = Object.prototype.hasOwnProperty.call(request.body ?? {}, 'basePrice')
    const { rows: beforeRows } = await query(
      'SELECT id, code, label_fa, max_items, is_active, base_price FROM ad_placements WHERE code = $1',
      [code],
    )
    if (!beforeRows[0]) throw new HttpError(404, 'این جایگاه پیدا نشد', { code: 'not_found' })
    const { rows } = await query(
      `UPDATE ad_placements
          SET label_fa = COALESCE($2, label_fa),
              max_items = COALESCE($3, max_items),
              is_active = COALESCE($4, is_active),
              base_price = CASE WHEN $5::boolean THEN $6 ELSE base_price END
        WHERE code = $1
        RETURNING id, code, label_fa, max_items, is_active, base_price`,
      [code, data.label ?? null, data.maxItems ?? null, data.isActive ?? null, hasBasePrice, data.basePrice ?? null],
    )
    if (!rows[0]) throw new HttpError(404, 'این جایگاه پیدا نشد', { code: 'not_found' })
    await recordAudit({
      request,
      action: 'placement.update',
      entityType: 'placement',
      entityId: code,
      before: beforeRows[0],
      after: rows[0],
    })

    return { ...toAdminPlacement(rows[0]), liveAds: 0, totalAds: 0, waiting: 0 }
  })

  // --- آگهی‌دهندگان ---------------------------------------------------------

  app.get('/advertisers', async (request) => {
    const filters = parseQuery(advertiserQuerySchema, {
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const { rows } = await query(
      `SELECT a.id, a.name, a.contact_email, a.website_url, a.created_at,
              (SELECT count(*)::int FROM ad_campaigns cp WHERE cp.advertiser_id = a.id) AS campaign_count,
              (SELECT count(*)::int
                 FROM ad_campaigns cp
                 JOIN ad_creatives cr ON cr.campaign_id = cp.id
                WHERE cp.advertiser_id = a.id AND cr.is_active) AS creative_count,
              ${TOTAL_COLUMN}
         FROM advertisers a
        ORDER BY a.name, a.id DESC
        LIMIT $1 OFFSET $2`,
      [filters.limit, filters.offset],
    )

    return listResponse(rows, {
      limit: filters.limit,
      offset: filters.offset,
      map: toAdminAdvertiser,
      count: countTotal({ from: 'advertisers a' }),
    })
  })

  app.post('/advertisers', async (request, reply) => {
    const data = parseBody(advertiserSchema, request.body)
    const { rows } = await query(
      `INSERT INTO advertisers (name, contact_email, website_url)
       VALUES ($1, $2, $3)
       RETURNING id, name, contact_email, website_url, created_at`,
      [data.name, data.contactEmail, data.websiteUrl],
    )
    await recordAudit({
      request,
      action: 'advertiser.create',
      entityType: 'advertiser',
      entityId: rows[0].id,
      after: rows[0],
    })
    return reply.code(201).send(toAdminAdvertiser({ ...rows[0], campaign_count: 0, creative_count: 0 }))
  })

  app.patch('/advertisers/:id', async (request) => {
    const id = parseId(request.params.id)
    const raw = request.body ?? {}
    const has = (key) => Object.prototype.hasOwnProperty.call(raw, key)
    const data = parseBody(advertiserPatchSchema, raw)
    const { rows: beforeRows } = await query(
      'SELECT id, name, contact_email, website_url FROM advertisers WHERE id = $1',
      [id],
    )
    if (!beforeRows[0]) throw new HttpError(404, 'این آگهی‌دهنده پیدا نشد', { code: 'not_found' })

    // هر فیلد فقط وقتی نوشته می‌شود که کلیدش در بدنه آمده باشد؛ پس فرستادن
    // رشته خالی/null واقعاً مقدار را پاک می‌کند (COALESCE این را ممکن نمی‌کرد).
    const { rows } = await query(
      `UPDATE advertisers
          SET name = CASE WHEN $2 THEN $3 ELSE name END,
              contact_email = CASE WHEN $4 THEN $5 ELSE contact_email END,
              website_url = CASE WHEN $6 THEN $7 ELSE website_url END
        WHERE id = $1
        RETURNING id, name, contact_email, website_url, created_at`,
      [
        id,
        has('name'),
        data.name ?? null,
        has('contactEmail'),
        data.contactEmail ?? null,
        has('websiteUrl'),
        data.websiteUrl ?? null,
      ],
    )
    if (!rows[0]) throw new HttpError(404, 'این آگهی‌دهنده پیدا نشد', { code: 'not_found' })
    await recordAudit({
      request,
      action: 'advertiser.update',
      entityType: 'advertiser',
      entityId: id,
      before: beforeRows[0],
      after: rows[0],
    })

    return toAdminAdvertiser({ ...rows[0], campaign_count: 0, creative_count: 0 })
  })

  // --- کمپین‌ها -------------------------------------------------------------

  app.get('/campaigns', async (request) => {
    const filters = parseQuery(campaignsQuerySchema, {
      advertiserId: pickString(request.query.advertiserId),
      status: pickString(request.query.status),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const params = []
    const conditions = []
    if (filters.advertiserId) {
      params.push(filters.advertiserId)
      conditions.push(`cp.advertiser_id = $${params.length}`)
    }
    if (filters.status) {
      params.push(filters.status)
      conditions.push(`cp.status = $${params.length}`)
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const listParams = [...params, filters.limit, filters.offset]

    const { rows } = await query(
      `SELECT cp.id, cp.advertiser_id, a.name AS advertiser_name, cp.name, cp.status,
              cp.starts_at, cp.ends_at, cp.budget_total, cp.created_at, cp.updated_at,
              (SELECT count(*)::int FROM ad_creatives cr WHERE cr.campaign_id = cp.id) AS creative_count,
              (SELECT count(*)::int FROM ad_creatives cr WHERE cr.campaign_id = cp.id AND cr.is_active) AS active_creative_count,
              ${TOTAL_COLUMN}
         FROM ad_campaigns cp
         JOIN advertisers a ON a.id = cp.advertiser_id
        ${where}
        ORDER BY cp.created_at DESC, cp.id DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return listResponse(rows, {
      limit: filters.limit,
      offset: filters.offset,
      map: toAdminCampaign,
      count: countTotal({
        from: 'ad_campaigns cp JOIN advertisers a ON a.id = cp.advertiser_id',
        where,
        params,
      }),
    })
  })

  // کمپین‌های فعالی که تا چند روز آینده تمام می‌شوند (یا همین حالا تمام شده‌اند).
  // مبنای هشدار «تمدید» است تا آگهی بی‌صدا خاموش نشود.
  app.get('/campaigns/expiring', async (request) => {
    const days = z.coerce.number().int().min(1).max(60).default(7).parse(
      pickString(request.query.days) ?? 7,
    )
    const { rows } = await query(
      `SELECT cp.id, cp.advertiser_id, a.name AS advertiser_name, cp.name, cp.status,
              cp.starts_at, cp.ends_at, cp.budget_total, cp.created_at, cp.updated_at,
              (SELECT count(*)::int FROM ad_creatives cr WHERE cr.campaign_id = cp.id) AS creative_count,
              (SELECT count(*)::int FROM ad_creatives cr
                WHERE cr.campaign_id = cp.id AND cr.is_active) AS active_creative_count
         FROM ad_campaigns cp
         JOIN advertisers a ON a.id = cp.advertiser_id
        WHERE cp.status = 'active'
          AND cp.ends_at <= now() + ($1 || ' days')::interval
          AND cp.ends_at > now() - interval '7 days'
        ORDER BY cp.ends_at, cp.id`,
      [days],
    )
    return { days, items: rows.map(toAdminCampaign) }
  })

  app.post('/campaigns', async (request, reply) => {
    const data = parseBody(campaignSchema, request.body)
    if (Date.parse(data.endsAt) <= Date.parse(data.startsAt)) {
      throw unprocessable({ endsAt: 'پایان کمپین باید بعد از شروع آن باشد' })
    }

    const advertiser = await query('SELECT id, name FROM advertisers WHERE id = $1', [data.advertiserId])
    if (!advertiser.rows[0]) throw unprocessable({ advertiserId: 'آگهی‌دهنده انتخاب‌شده وجود ندارد' })

    const { rows } = await query(
      `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at, budget_total)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, advertiser_id, name, status, starts_at, ends_at, budget_total, created_at, updated_at`,
      [data.advertiserId, data.name, data.status, data.startsAt, data.endsAt, data.budgetTotal],
    )

    await recordAudit({
      request,
      action: 'campaign.create',
      entityType: 'campaign',
      entityId: rows[0].id,
      after: data,
    })
    return reply.code(201).send(
      toAdminCampaign({
        ...rows[0],
        advertiser_name: advertiser.rows[0].name,
        creative_count: 0,
        active_creative_count: 0,
      }),
    )
  })

  app.patch('/campaigns/:id', async (request) => {
    const id = parseId(request.params.id)
    const patch = parseBody(campaignPatchSchema, request.body)
    const before = await query(
      'SELECT id, advertiser_id, name, status, starts_at, ends_at, budget_total, version FROM ad_campaigns WHERE id = $1',
      [id],
    )
    if (!before.rows[0]) throw new HttpError(404, 'این کمپین پیدا نشد', { code: 'not_found' })
    if (Number(patch.version) !== Number(before.rows[0].version)) {
      throw new HttpError(409, 'این کمپین هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }

    const current = before.rows[0]

    const startsAt = patch.startsAt ?? new Date(current.starts_at).toISOString()
    const endsAt = patch.endsAt ?? new Date(current.ends_at).toISOString()
    if (Date.parse(endsAt) <= Date.parse(startsAt)) {
      throw unprocessable({ endsAt: 'پایان کمپین باید بعد از شروع آن باشد' })
    }

    // Zod کلیدهای غایب را اضافه نمی‌کند؛ پس وجود کلید در خروجی parse همان
    // «در payload فرستاده شده» است و به request.body خام نیاز نیست.
    const hasBudget = 'budgetTotal' in patch

    const { rows } = await query(
      `UPDATE ad_campaigns
          SET name = COALESCE($2, name),
              status = COALESCE($3, status),
              starts_at = $4,
              ends_at = $5,
              budget_total = CASE WHEN $6 THEN $7 ELSE budget_total END,
              version = version + 1, updated_at = now()
        WHERE id = $1 AND version = $8
        RETURNING id, advertiser_id, name, status, starts_at, ends_at, budget_total, version, created_at, updated_at`,
      [
        id,
        patch.name ?? null,
        patch.status ?? null,
        startsAt,
        endsAt,
        hasBudget,
        patch.budgetTotal ?? null,
        patch.version,
      ],
    )
    if (!rows[0]) {
      throw new HttpError(409, 'این کمپین هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }

    await recordAudit({
      request,
      action: 'campaign.update',
      entityType: 'campaign',
      entityId: id,
      before: before.rows[0],
      after: rows[0],
    })

    const { rows: advertiserRows } = await query('SELECT name FROM advertisers WHERE id = $1', [current.advertiser_id])

    return toAdminCampaign({
      ...rows[0],
      advertiser_name: advertiserRows[0].name,
      creative_count: 0,
      active_creative_count: 0,
    })
  })

  app.post('/campaigns/:id/duplicate', async (request, reply) => {
    const id = parseId(request.params.id)
    const data = parseBody(campaignDuplicateSchema, request.body ?? {})
    const newId = await withTransaction(async (client) => {
      const { rows } = await client.query('SELECT * FROM ad_campaigns WHERE id = $1', [id])
      const source = rows[0]
      if (!source) throw new HttpError(404, 'این کمپین پیدا نشد', { code: 'not_found' })

      const startsAt = data.startsAt ?? new Date()
      const endsAt = data.endsAt ?? new Date(new Date(startsAt).getTime() + 30 * 86_400_000)
      if (Date.parse(endsAt) <= Date.parse(startsAt)) {
        throw unprocessable({ endsAt: 'پایان کمپین باید بعد از شروع آن باشد' })
      }
      const name = (data.name || `${source.name} (کپی)`).slice(0, 160)
      const { rows: created } = await client.query(
        `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at, budget_total)
         VALUES ($1, $2, 'draft', $3, $4, $5) RETURNING id`,
        [source.advertiser_id, name, startsAt, endsAt, source.budget_total],
      )
      const campaignId = created[0].id

      const { rows: creatives } = await client.query(
        'SELECT * FROM ad_creatives WHERE campaign_id = $1 AND deleted_at IS NULL ORDER BY id',
        [id],
      )
      for (const creative of creatives) {
        const { rows: copyRows } = await client.query(
          `INSERT INTO ad_creatives
             (campaign_id, type, title, description, sponsor, image_url, image_width,
              image_height, target_url, cta_label, priority, is_active)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, false)
           RETURNING id`,
          [
            campaignId,
            creative.type,
            creative.title,
            creative.description,
            creative.sponsor,
            creative.image_url,
            creative.image_width,
            creative.image_height,
            creative.target_url,
            creative.cta_label,
            creative.priority,
          ],
        )
        await client.query(
          `INSERT INTO ad_creative_placements (creative_id, placement_id)
           SELECT $1, placement_id FROM ad_creative_placements WHERE creative_id = $2`,
          [copyRows[0].id, creative.id],
        )
      }
      await recordAudit({
        client,
        request,
        action: 'campaign.duplicate',
        entityType: 'campaign',
        entityId: campaignId,
        before: { sourceId: String(id) },
        after: { name, startsAt, endsAt },
      })
      return campaignId
    })

    const { rows } = await query(
      `SELECT cp.*, a.name AS advertiser_name,
              (SELECT count(*)::int FROM ad_creatives cr WHERE cr.campaign_id = cp.id AND cr.deleted_at IS NULL) AS creative_count,
              (SELECT count(*)::int FROM ad_creatives cr WHERE cr.campaign_id = cp.id AND cr.is_active AND cr.deleted_at IS NULL) AS active_creative_count
         FROM ad_campaigns cp JOIN advertisers a ON a.id = cp.advertiser_id WHERE cp.id = $1`,
      [newId],
    )
    return reply.code(201).send(toAdminCampaign(rows[0]))
  })

  app.post('/campaigns/:id/extend', async (request) => {
    const id = parseId(request.params.id)
    const data = parseBody(campaignExtendSchema, request.body ?? {})
    const before = await query('SELECT * FROM ad_campaigns WHERE id = $1', [id])
    if (!before.rows[0]) throw new HttpError(404, 'این کمپین پیدا نشد', { code: 'not_found' })
    if (Number(data.version) !== Number(before.rows[0].version)) {
      throw new HttpError(409, 'این کمپین هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }
    const { rows } = await query(
      `UPDATE ad_campaigns
          SET ends_at = ends_at + ($2::int * interval '1 day'),
              version = version + 1, updated_at = now()
        WHERE id = $1 AND version = $3
        RETURNING id, advertiser_id, name, status, starts_at, ends_at, budget_total, version,
                  created_at, updated_at`,
      [id, data.days, data.version],
    )
    if (!rows[0]) {
      throw new HttpError(409, 'این کمپین هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }
    await recordAudit({
      request,
      action: 'campaign.extend',
      entityType: 'campaign',
      entityId: id,
      before: before.rows[0],
      after: rows[0],
    })
    const { rows: advertiserRows } = await query('SELECT name FROM advertisers WHERE id = $1', [
      rows[0].advertiser_id,
    ])
    return toAdminCampaign({ ...rows[0], advertiser_name: advertiserRows[0].name })
  })

  // لینک گزارش آگهی‌دهنده: توکن فقط یک بار برمی‌گردد؛ در دیتابیس هش آن می‌ماند.
  app.post(
    '/campaigns/:id/report-link',
    {
      preHandler: requireStepUp(),
      config: { rateLimit: { max: 20, timeWindow: '10 minutes' } },
    },
    async (request, reply) => {
      const id = parseId(request.params.id)
      const { days } = parseBody(
        z.object({ days: z.coerce.number().int().min(1).max(366).default(30) }),
        request.body ?? {},
      )
      const { rows } = await query('SELECT id FROM ad_campaigns WHERE id = $1', [id])
      if (!rows[0]) throw new HttpError(404, 'این کمپین پیدا نشد', { code: 'not_found' })

      const token = randomBytes(24).toString('hex')
      const tokenHash = createHash('sha256').update(token).digest('hex')
      const { rows: linkRows } = await query(
        `INSERT INTO ad_report_links (token_hash, campaign_id, days, expires_at, created_by)
         VALUES ($1, $2, $3, now() + interval '30 days', $4)
         RETURNING id, expires_at`,
        [tokenHash, id, days, request.authUser.id],
      )
      await recordAudit({
        request,
        action: 'campaign.report_link',
        entityType: 'campaign',
        entityId: id,
        after: { linkId: String(linkRows[0].id), days, expiresAt: linkRows[0].expires_at },
      })

      return reply.code(201).send({
        id: String(linkRows[0].id),
        token,
        path: `/api/ad-reports/${token}`,
        days,
        expiresAt: linkRows[0].expires_at,
      })
    },
  )

  app.delete(
    '/campaigns/report-links/:id',
    {
      preHandler: requireStepUp(),
      config: { rateLimit: { max: 20, timeWindow: '10 minutes' } },
    },
    async (request) => {
    const id = parseId(request.params.id)
    const { rows } = await query(
      `UPDATE ad_report_links
          SET revoked_at = COALESCE(revoked_at, now())
        WHERE id = $1
        RETURNING id, campaign_id, revoked_at`,
      [id],
    )
    if (!rows[0]) throw new HttpError(404, 'این لینک گزارش پیدا نشد', { code: 'not_found' })
    await recordAudit({
      request,
      action: 'campaign.report_link_revoke',
      entityType: 'campaign',
      entityId: String(rows[0].campaign_id),
      after: { linkId: id, revokedAt: rows[0].revoked_at },
    })
    return { ok: true, id, revokedAt: rows[0].revoked_at }
  })

  // --- درخواست‌های تبلیغات -------------------------------------------------

  // نوار ظرفیت بالای صف: برای هر جایگاه فعال، اشغال همین لحظه و ردیف‌های
  // در انتظار همان جایگاه. اپراتور قبل از تأیید می‌بیند کدام جایگاه پر است و
  // چرا تأیید ممکن است جایگزین/۴۰۹ بخواهد؛ «ظرفیت پر» دیگر فقط داخل ردیف
  // دیده نمی‌شود.
  app.get('/ad-requests/capacity', async () => {
    const { rows } = await query(
      `SELECT p.code, p.label_fa AS label, p.max_items::int AS "maxItems",
              (SELECT count(*)::int FROM ad_requests r
                WHERE r.status = 'pending' AND r.placement_code = p.code) AS pending,
              (SELECT count(*)::int
                 FROM ad_creative_placements cpl
                 JOIN ad_creatives cr ON cr.id = cpl.creative_id
                 JOIN ad_campaigns cp ON cp.id = cr.campaign_id
                WHERE cpl.placement_id = p.id
                  AND cr.is_active
                  AND cr.deleted_at IS NULL
                  AND cp.status = 'active'
                  AND cp.starts_at <= now()
                  AND cp.ends_at > now()) AS live
         FROM ad_placements p
        WHERE p.is_active
        ORDER BY p.id`,
    )
    return {
      items: rows.map((row) => ({
        code: row.code,
        label: row.label,
        maxItems: Number(row.maxItems),
        pending: Number(row.pending),
        live: Number(row.live),
        full: Number(row.live) >= Number(row.maxItems),
      })),
    }
  })

  app.get('/ad-requests', async (request) => {
    const filters = parseQuery(adRequestQuerySchema, {
      q: pickString(request.query.q),
      status: pickString(request.query.status),
      assigned: pickString(request.query.assigned),
      duplicates: pickString(request.query.duplicates),
      overdue: pickString(request.query.overdue),
      sort: pickString(request.query.sort),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
      mode: pickString(request.query.mode) ?? 'offset',
      cursor: pickString(request.query.cursor),
    })

    const params = []
    const conditions = []

    if (filters.q) {
      params.push(`%${filters.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(r.advertiser_name ILIKE $${params.length} ESCAPE '\\'
          OR r.title ILIKE $${params.length} ESCAPE '\\'
          OR r.contact_email ILIKE $${params.length} ESCAPE '\\'
          OR r.contact_phone ILIKE $${params.length} ESCAPE '\\'
          OR r.message ILIKE $${params.length} ESCAPE '\\'
          OR r.target_url ILIKE $${params.length} ESCAPE '\\')`,
      )
    }
    if (filters.status) {
      params.push(filters.status)
      conditions.push(`r.status = $${params.length}::ad_request_status`)
    }
    const assignedTo = filters.assigned === 'me' ? request.authUser?.id : filters.assigned
    if (assignedTo === 'unassigned') {
      conditions.push('r.assigned_to IS NULL')
    } else if (assignedTo) {
      params.push(assignedTo)
      conditions.push(`r.assigned_to = $${params.length}`)
    }
    if (filters.duplicates === 'only') {
      conditions.push('r.duplicate_of IS NOT NULL')
    } else if (filters.duplicates === 'exclude') {
      conditions.push('r.duplicate_of IS NULL')
    }
    if (filters.overdue === 'only') {
      conditions.push(
        "r.status IN ('pending', 'needs_info') AND r.created_at < now() - interval '48 hours'",
      )
    }
    /* c8 ignore stop */

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const bucket = `(r.status IN ('pending', 'needs_info'))::int`
    const direction = filters.sort === 'newest' ? 'DESC' : 'ASC'

    // شمارنده‌های صف مستقل از فیلترها هستند و شمارش فهرست نیستند؛ پس در حالت
    // cursor هم دقیقاً همین تصویر کامل صف به پاسخ اضافه می‌شود.
    async function queueSummary() {
      const { rows: summaryRows } = await query(
        `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
                count(*) FILTER (WHERE status = 'needs_info')::int AS needs_info,
                count(*) FILTER (WHERE duplicate_of IS NOT NULL
                                   AND status IN ('pending', 'needs_info'))::int AS duplicates,
                count(*) FILTER (WHERE status IN ('pending', 'needs_info')
                                   AND created_at < now() - interval '48 hours')::int AS overdue,
                floor(extract(epoch FROM now() - min(created_at)
                              FILTER (WHERE status IN ('pending', 'needs_info'))))::int AS oldest_open_age_seconds
           FROM ad_requests`,
      )
      const summary = summaryRows[0]
      return {
        pending: Number(summary.pending),
        needsInfo: Number(summary.needs_info),
        duplicates: Number(summary.duplicates),
        overdue: Number(summary.overdue),
        oldestOpenAgeSeconds:
          summary.oldest_open_age_seconds === null ? null : Number(summary.oldest_open_age_seconds),
      }
    }

    // keyset: صفحه‌های عمیق بدون COUNT(*) و بدون هزینه‌ی offset.
    if (filters.mode === 'cursor' || filters.cursor) {
      const keys = filters.cursor ? decodeCursor(filters.cursor, { withBucket: true }) : null
      const cursorParams = [...params]
      let keyset = ''
      if (keys) {
        cursorParams.push(keys.bucket, keys.createdAt, keys.id)
        const b = cursorParams.length - 2
        const c = cursorParams.length - 1
        const d = cursorParams.length
        keyset = `(${bucket} < $${b}
               OR (${bucket} = $${b}
                   AND (date_trunc('milliseconds', r.created_at), r.id) ${filters.sort === 'newest' ? '<' : '>'} ($${c}::timestamptz, $${d}::bigint)))`
      }
      cursorParams.push(filters.limit + 1)
      const l = cursorParams.length
      const cursorWhere = keyset ? (where ? `${where} AND ${keyset}` : `WHERE ${keyset}`) : where
      const { rows } = await query(
        `SELECT ${AD_REQUEST_SELECT}
           FROM ad_requests r
           LEFT JOIN ad_placements p ON p.code = r.placement_code
           LEFT JOIN users u ON u.id = r.assigned_to
          ${cursorWhere}
          ORDER BY ${bucket} DESC, date_trunc('milliseconds', r.created_at) ${direction}, r.id ${direction}
          LIMIT $${l}`,
        cursorParams,
      )
      return {
        ...cursorPage(rows, {
          limit: filters.limit,
          map: toAdminAdRequest,
          cursorOf: (row) =>
            encodeCursor([
              ['pending', 'needs_info'].includes(row.status) ? 1 : 0,
              new Date(row.created_at).toISOString(),
              String(row.id),
            ]),
        }),
        summary: await queueSummary(),
      }
    }

    const listParams = [...params, filters.limit, filters.offset]
    const { rows } = await query(
      `SELECT ${AD_REQUEST_SELECT}, ${TOTAL_COLUMN}
         FROM ad_requests r
         LEFT JOIN ad_placements p ON p.code = r.placement_code
         LEFT JOIN users u ON u.id = r.assigned_to
        ${where}
        ORDER BY ${bucket} DESC, r.created_at ${direction}, r.id ${direction}
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return {
      ...(await listResponse(rows, {
        limit: filters.limit,
        offset: filters.offset,
        map: toAdminAdRequest,
        count: countTotal({ from: 'ad_requests r', where, params }),
      })),
      summary: await queueSummary(),
    }
  })

  // بار کاری تیم برای واگذاری. این مسیر برای moderator هم باز است (برخلاف
  // `/team` که مدیریت حساب‌هاست) تا هنگام واگذاری، ظرفیت واقعی را ببیند.
  app.get('/ad-requests/assignees', async () => {
    const capacity = config.team.assignmentCapacity
    const { rows } = await query(
      `SELECT u.id, u.email, u.display_name, u.role,
              (SELECT count(*)::int
                 FROM ad_requests r
                WHERE r.assigned_to = u.id
                  AND r.status IN ('pending', 'needs_info')) AS open_assigned
         FROM users u
        WHERE u.status = 'active' AND u.role IN ('admin', 'moderator')
        ORDER BY open_assigned ASC, u.id ASC`,
    )
    return { capacity, items: rows.map((row) => toAssignee(row, capacity)) }
  })

  app.post('/ad-requests/:id/approve', async (request) => {
    const id = parseId(request.params.id)
    const options = parseBody(approveSchema, request.body ?? {})
    return approveRequest({ id, options, request })
  })

  // پیش‌بررسی تأیید: قبل از کلیک، ادمین می‌بیند جایگاه در بازه انتخابی پر است
  // و کدام آگهی‌ها آن را اشغال کرده‌اند (به‌جای حدس زدن از ۴۰۹).
  app.get('/ad-requests/:id/conflicts', async (request) => {
    const id = parseId(request.params.id)
    const days = z.coerce.number().int().min(1).max(365).default(30).parse(
      pickString(request.query.days) ?? 30,
    )
    const startsAt = pickString(request.query.startsAt) ?? new Date().toISOString()

    const { rows } = await query(
      `SELECT r.id, r.placement_code, r.type, p.id AS placement_id,
              p.label_fa, p.max_items, p.base_price
         FROM ad_requests r
         LEFT JOIN ad_placements p ON p.code = r.placement_code
        WHERE r.id = $1`,
      [id],
    )
    const item = rows[0]
    if (!item) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
    if (!item.placement_id) return { placement: null, full: false, conflicts: [], days }

    const endsAt = new Date(new Date(startsAt).getTime() + days * 86_400_000)
    const { rows: conflicts } = await query(
      `SELECT cr.id, cr.title, cp.name AS campaign_name, cp.ends_at
         FROM ad_creative_placements cpl
         JOIN ad_creatives cr ON cr.id = cpl.creative_id
         JOIN ad_campaigns cp ON cp.id = cr.campaign_id
        WHERE cpl.placement_id = $1
          AND cr.is_active AND cr.deleted_at IS NULL
          AND cp.status = 'active'
          AND cp.starts_at < $3::timestamptz
          AND cp.ends_at > $2::timestamptz
        ORDER BY cp.ends_at, cr.id`,
      [item.placement_id, startsAt, endsAt.toISOString()],
    )

    return {
      placement: { code: item.placement_code, label: item.label_fa },
      maxItems: Number(item.max_items),
      booked: conflicts.length,
      full: conflicts.length >= Number(item.max_items),
      basePrice: item.base_price === null ? null : Number(item.base_price),
      days,
      conflicts: conflicts.map((row) => ({
        id: String(row.id),
        title: row.title ?? '',
        campaignName: row.campaign_name,
        endsAt: row.ends_at,
      })),
    }
  })

  app.post('/ad-requests/:id/reject', async (request) => {
    const id = parseId(request.params.id)
    const body = parseBody(adRequestRejectSchema, request.body ?? {})
    return rejectRequest({ id, note: body.note, reason: body.reason, version: body.version, request })
  })

  app.post('/ad-requests/:id/needs-info', async (request) => {
    const id = parseId(request.params.id)
    const body = parseBody(adRequestRejectSchema, request.body ?? {})
    if (!body.note) throw unprocessable({ note: 'توضیح لازم است تا برای آگهی‌دهنده ارسال شود' })
    return needsInfoRequest({ id, note: body.note, version: body.version, request })
  })

  app.patch('/ad-requests/:id/content', async (request) => {
    const id = parseId(request.params.id)
    const data = parseBody(adRequestContentSchema, request.body ?? {})

    await withTransaction(async (client) => {
      const { rows } = await client.query('SELECT * FROM ad_requests WHERE id = $1 FOR UPDATE', [id])
      const current = rows[0]
      if (!current) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
      if (!['pending', 'needs_info'].includes(current.status)) {
        throw new HttpError(409, 'این درخواست بسته شده است', { code: 'already_reviewed' })
      }
      if (Number(data.version) !== Number(current.version)) {
        throw new HttpError(409, 'این درخواست هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
          code: 'stale_version',
        })
      }

      const { rows: placementRows } = await client.query(
        'SELECT id, code, label_fa, max_items, allowed_types FROM ad_placements WHERE code = $1 AND is_active',
        [data.placementCode],
      )
      const placement = placementRows[0]
      if (!placement) throw unprocessable({ placementCode: 'این جایگاه وجود ندارد یا غیرفعال است' })
      const formatError = placementFormatError([placement], data.type)
      if (formatError) throw unprocessable({ type: formatError })
      assertCreativeConsistent({
        type: data.type,
        title: data.title,
        description: data.description,
        imageUrl: data.imageUrl,
        imageWidth: data.imageWidth,
        imageHeight: data.imageHeight,
      })

      await client.query(
        `UPDATE ad_requests
            SET advertiser_name = $2, contact_name = $3, contact_email = $4,
                contact_phone = $16, message = $17,
                placement_code = $5, type = $6, title = $7, description = $8,
                sponsor = $9, image_url = $10, image_width = $11, image_height = $12,
                target_url = $13, cta_label = $14,
                status = CASE WHEN status = 'needs_info' THEN 'pending'::ad_request_status ELSE status END,
                review_note = NULL, rejection_reason = NULL,
                version = version + 1, updated_at = now()
          WHERE id = $1 AND version = $15`,
        [
          id,
          data.advertiserName,
          data.contactName,
          data.contactEmail,
          data.placementCode,
          CREATIVE_TYPES[data.type],
          data.title ?? null,
          data.description ?? null,
          data.sponsor ?? null,
          data.imageUrl ?? null,
          data.imageWidth ?? null,
          data.imageHeight ?? null,
          data.targetUrl,
          data.ctaLabel ?? null,
          data.version,
          data.contactPhone ?? null,
          data.message ?? null,
        ],
      )
      await recordAudit({
        client,
        request,
        action: 'request.content_update',
        entityType: 'ad_request',
        entityId: id,
        before: { status: current.status, version: current.version },
        after: { ...data, status: current.status === 'needs_info' ? 'pending' : current.status },
      })
    })

    return loadAdRequest(id)
  })

  app.patch('/ad-requests/:id/meta', async (request) => {
    const id = parseId(request.params.id)
    const data = parseBody(adRequestMetaSchema, request.body ?? {})

    await withTransaction(async (client) => {
      const { rows } = await client.query('SELECT * FROM ad_requests WHERE id = $1 FOR UPDATE', [id])
      const current = rows[0]
      if (!current) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
      if (Number(data.version) !== Number(current.version)) {
        throw new HttpError(409, 'این درخواست هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
          code: 'stale_version',
        })
      }

      const previousAssignee = current.assigned_to ? String(current.assigned_to) : null
      const nextAssignee = data.assignedTo ?? null

      if (nextAssignee) {
        const { rows: assignee } = await client.query(
          "SELECT id FROM users WHERE id = $1 AND status = 'active' AND role IN ('admin', 'moderator')",
          [nextAssignee],
        )
        if (!assignee[0]) throw unprocessable({ assignedTo: 'این کاربر قابل تخصیص نیست' })
      }

      // فقط جا‌به‌جایی بار جدید می‌سازد؛ ویرایش یادداشت روی همان مسئول (حتی
      // وقتی به سقف رسیده) نباید مسدود شود. قفل advisory همان قفلی است که
      // واگذاری عادلانه می‌گیرد تا شمارش/نوشتن هم‌زمان از سقف عبور نکند.
      if (nextAssignee && nextAssignee !== previousAssignee) {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('ad_request_assignment'))")
        const capacity = config.team.assignmentCapacity
        const { rows: load } = await client.query(
          `SELECT count(*)::int AS open_assigned
             FROM ad_requests
            WHERE assigned_to = $1
              AND status IN ('pending', 'needs_info')
              AND id <> $2`,
          [nextAssignee, id],
        )
        const openAssigned = Number(load[0].open_assigned)
        if (openAssigned >= capacity) {
          throw new HttpError(
            409,
            `ظرفیت واگذاری این عضو پر است (${openAssigned} از ${capacity} درخواست باز)`,
            {
              code: 'assignee_at_capacity',
              fields: { assignedTo: 'ظرفیت واگذاری این عضو پر است' },
            },
          )
        }
      }

      await client.query(
        `UPDATE ad_requests
            SET assigned_to = $2, internal_note = $3, version = version + 1, updated_at = now()
          WHERE id = $1 AND version = $4`,
        [id, data.assignedTo ?? null, data.internalNote ?? null, data.version],
      )
      await recordAudit({
        client,
        request,
        action: 'request.meta_update',
        entityType: 'ad_request',
        entityId: id,
        before: { assignedTo: current.assigned_to, internalNote: current.internal_note },
        after: { assignedTo: data.assignedTo ?? null, internalNote: data.internalNote ?? null },
      })
    })

    return loadAdRequest(id)
  })

  // واگذاری عادلانه: کم‌بارترین عضو فعال که هنوز ظرفیت دارد. انتخاب و نوشتن
  // داخل یک تراکنش با قفل مشترک انجام می‌شود تا دو واگذاری هم‌زمان یک نفر را
  // دوبار انتخاب نکنند و سقف ظرفیت رد نشود.
  app.post('/ad-requests/:id/assign-fair', async (request) => {
    const id = parseId(request.params.id)
    const data = parseBody(adRequestFairAssignSchema, request.body ?? {})
    const capacity = config.team.assignmentCapacity

    await withTransaction(async (client) => {
      const { rows } = await client.query('SELECT * FROM ad_requests WHERE id = $1 FOR UPDATE', [id])
      const current = rows[0]
      if (!current) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
      if (Number(data.version) !== Number(current.version)) {
        throw new HttpError(409, 'این درخواست هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
          code: 'stale_version',
        })
      }
      if (!['pending', 'needs_info'].includes(current.status)) {
        throw new HttpError(409, 'این درخواست دیگر در صف باز نیست', { code: 'already_reviewed' })
      }

      await client.query("SELECT pg_advisory_xact_lock(hashtext('ad_request_assignment'))")

      const { rows: candidates } = await client.query(
        `SELECT u.id, u.email, u.display_name, u.role,
                (SELECT count(*)::int
                   FROM ad_requests r
                  WHERE r.assigned_to = u.id
                    AND r.status IN ('pending', 'needs_info')) AS open_assigned
           FROM users u
          WHERE u.status = 'active' AND u.role IN ('admin', 'moderator')
          ORDER BY open_assigned ASC, u.id ASC`,
      )

      if (!candidates.length) {
        throw new HttpError(409, 'هیچ عضو فعالی برای واگذاری نیست', { code: 'no_eligible_assignee' })
      }

      const target = pickLeastLoadedAssignee(candidates, capacity)
      if (!target) {
        throw new HttpError(
          409,
          `ظرفیت واگذاری همه اعضای تیم پر است (${capacity} درخواست باز برای هر نفر)`,
          { code: 'team_capacity_exhausted' },
        )
      }

      await client.query(
        `UPDATE ad_requests
            SET assigned_to = $2, version = version + 1, updated_at = now()
          WHERE id = $1`,
        [id, target.id],
      )
      await recordAudit({
        client,
        request,
        action: 'request.assign_fair',
        entityType: 'ad_request',
        entityId: id,
        before: { assignedTo: current.assigned_to ? String(current.assigned_to) : null },
        after: {
          assignedTo: String(target.id),
          openAssigned: Number(target.open_assigned),
          capacity,
        },
      })
    })

    return loadAdRequest(id)
  })

  app.post('/ad-requests/bulk', async (request) => {
    const body = parseBody(bulkSchema, request.body ?? {})
    if (body.action === 'needs_info' && !body.note) {
      throw unprocessable({ note: 'توضیح لازم است تا برای آگهی‌دهنده ارسال شود' })
    }
    const results = []
    for (const rawId of body.ids) {
      const id = parseId(rawId)
      try {
        if (body.action === 'approve') {
          await approveRequest({ id, options: { durationDays: body.durationDays }, request })
        } else if (body.action === 'reject') {
          await rejectRequest({ id, note: body.note, reason: body.reason, request })
        } else {
          await needsInfoRequest({ id, note: body.note, request })
        }
        results.push({ id: rawId, ok: true })
      } catch (error) {
        results.push({
          id: rawId,
          ok: false,
          code: error instanceof HttpError ? error.code : 'processing_failed',
          message: error instanceof HttpError ? error.message : 'پردازش این درخواست با خطا روبه‌رو شد',
        })
      }
    }
    return {
      action: body.action,
      succeeded: results.filter((item) => item.ok).length,
      failed: results.filter((item) => !item.ok).length,
      results,
    }
  })

  // --- صف بازبینی آگهی‌های کاربر -------------------------------------------

  app.get('/listings', async (request) => {
    const filters = parseQuery(listingQuerySchema, {
      kind: pickString(request.query.kind),
      status: pickString(request.query.status),
      q: pickString(request.query.q),
      sort: pickString(request.query.sort),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
      mode: pickString(request.query.mode) ?? 'offset',
      cursor: pickString(request.query.cursor),
    })

    const params = []
    const conditions = []

    if (filters.kind) {
      params.push(filters.kind)
      conditions.push(`t.kind = $${params.length}`)
    }
    if (filters.status) {
      params.push(filters.status)
      conditions.push(`t.status = $${params.length}::listing_status`)
    }
    if (filters.q) {
      params.push(`%${filters.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(t.title ILIKE $${params.length} ESCAPE '\\'
          OR t.contact_email ILIKE $${params.length} ESCAPE '\\'
          OR coalesce(t.company_name, '') ILIKE $${params.length} ESCAPE '\\')`,
      )
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const bucket = "(t.status = 'pending_review')::int"
    const direction = filters.sort === 'newest' ? 'DESC' : 'ASC'

    // شمارنده‌های صف مستقل از فیلترها هستند و شمارش فهرست نیستند؛ در حالت cursor
    // هم همان تصویر کامل صف با پاسخ می‌آید تا UI چیزی از دست ندهد.
    async function queueSummary() {
      const { rows: summaryRows } = await query(
        `SELECT count(*) FILTER (WHERE status = 'pending_review')::int AS pending,
                count(*) FILTER (WHERE kind = 'classified'
                                   AND status = 'pending_review')::int AS pending_classified,
                count(*) FILTER (WHERE kind = 'job'
                                   AND status = 'pending_review')::int AS pending_job,
                count(*) FILTER (WHERE duplicate_of IS NOT NULL
                                   AND status = 'pending_review')::int AS duplicates,
                count(*) FILTER (WHERE status = 'pending_review'
                                   AND created_at < now() - interval '48 hours')::int AS overdue,
                floor(extract(epoch FROM now() - min(created_at)
                              FILTER (WHERE status = 'pending_review')))::int AS oldest_open_age_seconds
           FROM (${LISTING_SELECT}) t`,
      )
      const summary = summaryRows[0]
      return {
        pending: Number(summary.pending),
        pendingClassified: Number(summary.pending_classified),
        pendingJob: Number(summary.pending_job),
        duplicates: Number(summary.duplicates),
        overdue: Number(summary.overdue),
        oldestOpenAgeSeconds:
          summary.oldest_open_age_seconds === null ? null : Number(summary.oldest_open_age_seconds),
      }
    }

    // keyset: کلید مرتب‌سازی (اولویت، زمان، شناسه) در cursor ذخیره می‌شود.
    if (filters.mode === 'cursor' || filters.cursor) {
      const keys = filters.cursor ? decodeCursor(filters.cursor, { withBucket: true }) : null
      const cursorParams = [...params]
      let keyset = ''
      if (keys) {
        cursorParams.push(keys.bucket, keys.createdAt, keys.id)
        const b = cursorParams.length - 2
        const c = cursorParams.length - 1
        const d = cursorParams.length
        keyset = `(${bucket} < $${b}
               OR (${bucket} = $${b}
                   AND (date_trunc('milliseconds', t.created_at), t.id) ${filters.sort === 'newest' ? '<' : '>'} ($${c}::timestamptz, $${d}::bigint)))`
      }
      cursorParams.push(filters.limit + 1)
      const l = cursorParams.length
      const cursorWhere = keyset ? (where ? `${where} AND ${keyset}` : `WHERE ${keyset}`) : where
      const { rows } = await query(
        `SELECT t.* FROM (${LISTING_SELECT}) t
          ${cursorWhere}
          ORDER BY ${bucket} DESC, date_trunc('milliseconds', t.created_at) ${direction}, t.id ${direction}
          LIMIT $${l}`,
        cursorParams,
      )
      return {
        ...cursorPage(rows, {
          limit: filters.limit,
          map: toAdminListing,
          cursorOf: (row) =>
            encodeCursor([
              row.status === 'pending_review' ? 1 : 0,
              new Date(row.created_at).toISOString(),
              String(row.id),
            ]),
        }),
        summary: await queueSummary(),
      }
    }

    const listParams = [...params, filters.limit, filters.offset]
    const { rows } = await query(
      `SELECT t.*, ${TOTAL_COLUMN} FROM (${LISTING_SELECT}) t
        ${where}
        ORDER BY ${bucket} DESC,
                 t.created_at ${direction},
                 t.id ${direction}
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return {
      ...(await listResponse(rows, {
        limit: filters.limit,
        offset: filters.offset,
        map: toAdminListing,
        count: countTotal({ from: `(${LISTING_SELECT}) t`, where, params }),
      })),
      summary: await queueSummary(),
    }
  })

  app.post('/listings/:kind/:id/approve', async (request) => {
    const kind = listingKind(request.params.kind)
    const id = parseId(request.params.id)
    const body = parseBody(listingApproveSchema, request.body ?? {})
    return approveListing({ kind, id, durationDays: body.durationDays, version: body.version, request })
  })

  app.post('/listings/:kind/:id/reject', async (request) => {
    const kind = listingKind(request.params.kind)
    const id = parseId(request.params.id)
    const body = parseBody(listingRejectSchema, request.body ?? {})
    if (!body.note) throw unprocessable({ note: 'دلیل رد را برای آگهی‌دهنده بنویسید' })
    return rejectListing({ kind, id, note: body.note, reason: body.reason, version: body.version, request })
  })

  // --- صف گزارش تخلف ------------------------------------------------

  app.get('/content-reports', async (request) => {
    const filters = parseQuery(contentReportQuerySchema, {
      status: pickString(request.query.status),
      targetType: pickString(request.query.targetType),
      q: pickString(request.query.q),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const params = []
    const conditions = []

    if (filters.status) {
      params.push(filters.status)
      conditions.push(`r.status = $${params.length}`)
    }
    if (filters.targetType) {
      params.push(filters.targetType)
      conditions.push(`r.target_type = $${params.length}`)
    }
    if (filters.q) {
      params.push(`%${filters.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(r.target_title ILIKE $${params.length} ESCAPE '\\'
          OR r.details ILIKE $${params.length} ESCAPE '\\'
          OR r.reporter_email ILIKE $${params.length} ESCAPE '\\')`,
      )
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const listParams = [...params, filters.limit, filters.offset]

    const [{ rows }, { rows: summaryRows }] = await Promise.all([
      query(
        `SELECT r.*, u.display_name AS resolved_by_name, ${TOTAL_COLUMN}
           FROM content_reports r
           LEFT JOIN users u ON u.id = r.resolved_by
           ${where}
          ORDER BY CASE WHEN r.status = 'open' THEN 0 ELSE 1 END,
                   r.last_reported_at DESC,
                   r.id DESC
          LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams,
      ),
      query(
        `SELECT count(*) FILTER (WHERE status = 'open')::int AS open,
                count(*) FILTER (WHERE status = 'open' AND target_type = 'classified')::int AS open_classified,
                count(*) FILTER (WHERE status = 'open' AND target_type = 'job')::int AS open_job,
                count(*) FILTER (WHERE status = 'open' AND target_type = 'news')::int AS open_news,
                count(*) FILTER (WHERE action_taken = 'removed')::int AS removed,
                floor(extract(epoch FROM now() - min(last_reported_at)
                              FILTER (WHERE status = 'open')))::int AS oldest_open_age_seconds
           FROM content_reports`,
      ),
    ])

    const summary = summaryRows[0]

    return {
      ...(await listResponse(rows, {
        limit: filters.limit,
        offset: filters.offset,
        map: toAdminContentReport,
        count: countTotal({ from: 'content_reports r', where, params }),
      })),
      summary: {
        // همه از count(*) FILTER بدون GROUP BY می‌آیند: یک ردیف، هیچ‌گاه null.
        open: Number(summary.open),
        openClassified: Number(summary.open_classified),
        openJob: Number(summary.open_job),
        openNews: Number(summary.open_news),
        removed: Number(summary.removed),
        oldestOpenAgeSeconds:
          summary.oldest_open_age_seconds === null
            ? null
            : Number(summary.oldest_open_age_seconds),
      },
    }
  })

  app.get('/content-reports/:id', async (request) => {
    return loadContentReport(parseId(request.params.id))
  })

  app.post('/content-reports/:id/resolve', async (request) => {
    const id = parseId(request.params.id)
    const body = parseBody(contentReportResolveSchema, request.body ?? {})
    return resolveContentReport({ id, action: body.action, note: body.note, request })
  })

  // --- کسب‌وکارها (دایرکتوری عمومی /businesses) --------------------------

  // گزینه‌های فرم: دسته‌ها و شهرهای فعال، مستقیم از همان جدول‌های مرجع.
  app.get('/business-options', async () => {
    const [{ rows: categories }, { rows: cities }] = await Promise.all([
      query('SELECT id, slug, name_fa FROM business_categories WHERE is_active ORDER BY sort_order, id'),
      query('SELECT id, slug, name_fa FROM locations WHERE is_active ORDER BY sort_order, id'),
    ])

    return {
      categories: categories.map((row) => ({ id: String(row.id), slug: row.slug, name: row.name_fa })),
      cities: cities.map((row) => ({ id: String(row.id), slug: row.slug, name: row.name_fa })),
    }
  })

  app.get('/businesses', async (request) => {
    const filters = parseQuery(businessQuerySchema, {
      q: pickString(request.query.q),
      category: pickString(request.query.category),
      state: pickString(request.query.state),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const params = []
    const conditions = []

    if (filters.q) {
      params.push(`%${filters.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(co.name ILIKE $${params.length} ESCAPE '\\' OR co.slug ILIKE $${params.length} ESCAPE '\\' OR co.tagline ILIKE $${params.length} ESCAPE '\\')`,
      )
    }
    if (filters.category) {
      params.push(filters.category)
      conditions.push(`c.slug = $${params.length}`)
    }
    if (filters.state) {
      params.push(filters.state === 'published')
      conditions.push(`co.is_published = $${params.length}`)
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

    const { rows: countRows } = await query(
      `SELECT count(*)::int AS total ${BUSINESS_FROM} ${where}`,
      params,
    )

    const listParams = [...params, filters.limit, filters.offset]
    const { rows } = await query(
      `SELECT ${BUSINESS_SELECT} ${BUSINESS_FROM} ${where}
        ORDER BY co.updated_at DESC, co.id DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return {
      items: rows.map(toAdminBusiness),
      total: Number(countRows[0].total),
      limit: filters.limit,
      offset: filters.offset,
    }
  })

  app.post('/businesses', async (request, reply) => {
    const data = parseBody(businessSchema, request.body)
    await assertBusinessReferences(data)

    // slug دستی باید یکتا باشد؛ slug خودکار پسوند عددی می‌گیرد.
    let slug
    if (data.slug) {
      const { rows } = await query('SELECT 1 FROM companies WHERE slug = $1 LIMIT 1', [data.slug])
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای کسب‌وکار دیگری ثبت شده است' })
      slug = data.slug
    } else {
      slug = await uniqueBusinessSlug(slugifyBusinessName(data.name))
    }

    const publishedAt = data.isPublished ? new Date().toISOString() : null

    const { rows } = await query(
      `INSERT INTO companies
         (slug, name, category_id, location_id, tagline, description,
          contact_email, contact_phone, website_url, logo_url, is_published, published_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING id`,
      [
        slug,
        data.name,
        data.categoryId,
        data.cityId,
        data.tagline,
        data.description,
        data.contactEmail,
        data.contactPhone,
        data.websiteUrl,
        data.logoUrl,
        data.isPublished,
        publishedAt,
      ],
    )

    const created = await loadBusiness(rows[0].id)
    await recordAudit({
      request,
      action: 'business.create',
      entityType: 'business',
      entityId: rows[0].id,
      after: created,
    })
    return reply.code(201).send(created)
  })

  app.patch('/businesses/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadBusinessRow(id)
    const raw = request.body ?? {}
    const has = (key) => Object.prototype.hasOwnProperty.call(raw, key)
    const patch = parseBody(businessPatchSchema, raw)

    const merged = {
      name: has('name') ? patch.name : current.name,
      slug: has('slug') ? patch.slug : current.slug,
      categoryId: has('categoryId') ? patch.categoryId : String(current.category_id),
      cityId: has('cityId') ? patch.cityId : current.city_id ? String(current.city_id) : null,
      tagline: has('tagline') ? patch.tagline : current.tagline,
      description: has('description') ? patch.description : current.description,
      contactEmail: has('contactEmail') ? patch.contactEmail : current.contact_email,
      contactPhone: has('contactPhone') ? patch.contactPhone : current.contact_phone,
      websiteUrl: has('websiteUrl') ? patch.websiteUrl : current.website_url,
      logoUrl: has('logoUrl') ? patch.logoUrl : current.logo_url,
      isPublished: has('isPublished') ? patch.isPublished : current.is_published,
    }

    await assertBusinessReferences(merged)

    let slug = merged.slug
    if (!slug) {
      slug = await uniqueBusinessSlug(slugifyBusinessName(merged.name), id)
    } else if (slug !== current.slug) {
      const { rows } = await query('SELECT 1 FROM companies WHERE slug = $1 AND id <> $2::bigint LIMIT 1', [
        slug,
        id,
      ])
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای کسب‌وکار دیگری ثبت شده است' })
    }

    // تاریخ انتشار فقط در اولین انتشار ثبت می‌شود و در ویرایش‌های بعدی می‌ماند.
    const publishedAt = merged.isPublished
      ? current.published_at ?? new Date().toISOString()
      : current.published_at

    await query(
      `UPDATE companies
          SET name = $2,
              slug = $3,
              category_id = $4,
              location_id = $5,
              tagline = $6,
              description = $7,
              contact_email = $8,
              contact_phone = $9,
              website_url = $10,
              logo_url = $11,
              is_published = $12,
              published_at = $13,
              updated_at = now()
        WHERE id = $1`,
      [
        id,
        merged.name,
        slug,
        merged.categoryId,
        merged.cityId,
        merged.tagline,
        merged.description,
        merged.contactEmail,
        merged.contactPhone,
        merged.websiteUrl,
        merged.logoUrl,
        merged.isPublished,
        publishedAt,
      ],
    )

    // نشانی قبلی برای ۳۰۱ نگه داشته می‌شود؛ تغییر slug نباید بک‌لینک‌های قبلی
    // را به ۴۰۴ تبدیل کند.
    await rememberSlug('business', id, current.slug, slug)

    const updated = await loadBusiness(id)
    await recordAudit({
      request,
      action: 'business.update',
      entityType: 'business',
      entityId: id,
      before: toAdminBusiness(current),
      after: updated,
    })
    return updated
  })

  // تغییر وضعیت انتشار بدون بازفرستادن کل فرم (از دکمه جدول).
  app.patch('/businesses/:id/publish', async (request) => {
    const id = parseId(request.params.id)
    const { isPublished } = parseBody(businessPublishSchema, request.body)

    const { rows } = await query(
      `UPDATE companies
          SET is_published = $2,
              published_at = CASE
                WHEN $2 AND published_at IS NULL THEN now()
                ELSE published_at
              END,
              updated_at = now()
        WHERE id = $1
        RETURNING id`,
      [id, isPublished],
    )
    if (!rows[0]) throw new HttpError(404, 'این کسب‌وکار پیدا نشد', { code: 'not_found' })
    await recordAudit({
      request,
      action: isPublished ? 'business.publish' : 'business.unpublish',
      entityType: 'business',
      entityId: id,
      after: { isPublished },
    })

    return loadBusiness(id)
  })

  app.delete('/businesses/:id', async (request) => {
    const id = parseId(request.params.id)
    // ارجاع‌های احتمالی (job_ads، advertisers) با ON DELETE SET NULL پاک می‌شوند
    // و هیچ ردیف یتیمی نمی‌ماند.
    const before = await loadBusiness(id)
    const { rowCount } = await query('DELETE FROM companies WHERE id = $1', [id])
    if (!rowCount) throw new HttpError(404, 'این کسب‌وکار پیدا نشد', { code: 'not_found' })
    await recordAudit({ request, action: 'business.delete', entityType: 'business', entityId: id, before })

    return { ok: true }
  })

  // --- اخبار -----------------------------------------------------------------

  // گزینه‌های فرم: همان جدول‌های مرجع خبر.
  app.get('/news-options', async () => {
    const [{ rows: categories }, { rows: sources }] = await Promise.all([
      query('SELECT slug, name_fa FROM news_categories WHERE is_active ORDER BY sort_order, id'),
      query('SELECT slug, name FROM news_sources WHERE is_active ORDER BY name'),
    ])

    return {
      categories: categories.map((row) => ({ slug: row.slug, label: row.name_fa })),
      sources: sources.map((row) => ({ slug: row.slug, label: row.name })),
    }
  })

  app.get('/news', async (request) => {
    const filters = parseQuery(newsQuerySchema, {
      q: pickString(request.query.q),
      category: pickString(request.query.category),
      status: pickString(request.query.status),
      swedish: pickString(request.query.swedish),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const params = []
    const conditions = []

    if (filters.q) {
      params.push(`%${filters.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(a.title ILIKE $${params.length} ESCAPE '\\' OR a.summary ILIKE $${params.length} ESCAPE '\\' OR a.slug ILIKE $${params.length} ESCAPE '\\')`,
      )
    }
    // شیفت تحریریه: «کدام خبرهایی هنوز نسخهٔ سوئدی ندارند» — همان شرط داشبورد.
    if (filters.swedish === 'yes') conditions.push(NEWS_HAS_SWEDISH)
    if (filters.swedish === 'no') conditions.push(`NOT ${NEWS_HAS_SWEDISH}`)
    if (filters.category) {
      params.push(filters.category)
      conditions.push(`c.slug = $${params.length}`)
    }
    if (filters.status) {
      params.push(filters.status)
      conditions.push(`a.status = $${params.length}`)
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

    const { rows: countRows } = await query(
      `SELECT count(*)::int AS total ${NEWS_FROM} ${where}`,
      params,
    )

    const listParams = [...params, filters.limit, filters.offset]
    const { rows } = await query(
      `SELECT ${NEWS_SELECT} ${NEWS_FROM} ${where}
        ORDER BY a.published_at DESC NULLS LAST, a.id DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return {
      items: rows.map(toAdminNews),
      total: Number(countRows[0].total),
      limit: filters.limit,
      offset: filters.offset,
    }
  })

  app.post('/news', async (request, reply) => {
    const data = parseBody(newsSchema, request.body)
    assertNewsPublishable(data)
    assertNewsImageAlt(data)
    // alt به تصویر تعلق دارد؛ خبر بدون کاور متن جانشین ذخیره نمی‌کند.
    if (!data.coverImageUrl) data.imageAlt = null

    const categoryId = await newsCategoryId(data.categorySlug)
    const sourceId = await newsSourceId(data.sourceSlug)

    let slug
    if (data.slug) {
      const { rows } = await query('SELECT 1 FROM news_articles WHERE slug = $1 LIMIT 1', [data.slug])
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای خبر دیگری ثبت شده است' })
      slug = data.slug
    } else {
      slug = await uniqueNewsSlug(slugifyNewsTitle(data.title))
    }

    // خبر منتشرشده بدون تاریخ در ویو عمومی دیده نمی‌شود؛ تاریخ همین لحظه.
    const publishedAt =
      data.status === 'published' ? (data.publishedAt ?? new Date().toISOString()) : data.publishedAt

    const { rows } = await query(
      `INSERT INTO news_articles
         (slug, category_id, source_id, source_url, title, summary, body,
          reading_time_minutes, status, published_at, title_sv, excerpt_sv, body_sv,
          cover_image_url, image_alt)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING id`,
      [
        slug,
        categoryId,
        sourceId,
        data.sourceUrl,
        data.title,
        data.summary,
        data.body,
        data.readingTime,
        data.status,
        publishedAt,
        data.titleSv,
        data.excerptSv,
        data.bodySv ?? null,
        data.coverImageUrl,
        data.imageAlt ?? null,
      ],
    )

    const newsId = rows[0].id
    await recordAudit({
      request,
      action: 'news.create',
      entityType: 'news',
      entityId: newsId,
      after: { slug, title: data.title, status: data.status },
    })

    if (data.status === 'published' && data.sendPush) {
      await enqueuePushEvent({ query }, {
        entityType: 'news',
        entityId: newsId,
        triggerKind: 'publish',
        channel: 'news',
        categorySlug: data.categorySlug,
        pushScope: data.pushScope ?? 'category',
        title: data.title,
        body: data.summary || data.title,
        targetUrl: `/news/${slug}`,
        imageUrl: data.coverImageUrl,
        createdByAdminId: request.authUser?.id ?? null,
      })
    }

    return reply.code(201).send(await loadNews(newsId))
  })

  app.patch('/news/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadNewsRow(id)
    const raw = request.body ?? {}
    const has = (key) => Object.prototype.hasOwnProperty.call(raw, key)
    const patch = parseBody(newsPatchSchema, raw)

    const merged = {
      title: has('title') ? patch.title : current.title,
      slug: has('slug') ? patch.slug : current.slug,
      categorySlug: has('categorySlug') ? patch.categorySlug : current.category_slug,
      sourceSlug: has('sourceSlug') ? patch.sourceSlug : current.source_slug,
      sourceUrl: has('sourceUrl') ? patch.sourceUrl : current.source_url,
      summary: has('summary') ? patch.summary : current.summary,
      titleSv: has('titleSv') ? patch.titleSv : current.title_sv,
      excerptSv: has('excerptSv') ? patch.excerptSv : current.excerpt_sv,
      bodySv: has('bodySv') ? patch.bodySv : current.body_sv,
      coverImageUrl: has('coverImageUrl')
        ? patch.coverImageUrl
        : (current.cover_image_url ?? null),
      imageAlt: has('imageAlt') ? patch.imageAlt : (current.image_alt ?? null),
      body: has('body') ? patch.body : current.body,
      readingTime: has('readingTime') ? patch.readingTime : current.reading_time_minutes,
      status: has('status') ? patch.status : current.status,
      publishedAt: has('publishedAt')
        ? patch.publishedAt
        : current.published_at
          ? new Date(current.published_at).toISOString()
          : null,
    }

    if (!merged.coverImageUrl) merged.imageAlt = null
    assertNewsPublishable(merged)
    assertNewsImageAlt(merged)

    const categoryId = await newsCategoryId(merged.categorySlug)
    const sourceId = await newsSourceId(merged.sourceSlug)

    let slug = merged.slug
    if (!slug) {
      slug = await uniqueNewsSlug(slugifyNewsTitle(merged.title), id)
    } else if (slug !== current.slug) {
      const { rows } = await query('SELECT 1 FROM news_articles WHERE slug = $1 AND id <> $2::bigint LIMIT 1', [
        slug,
        id,
      ])
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای خبر دیگری ثبت شده است' })
    }

    const publishedAt =
      merged.status === 'published' ? (merged.publishedAt ?? new Date().toISOString()) : merged.publishedAt

    await query(
      `UPDATE news_articles
          SET slug = $2,
              category_id = $3,
              source_id = $4,
              source_url = $5,
              title = $6,
              summary = $7,
              body = $8,
              reading_time_minutes = $9,
              status = $10,
              published_at = $11,
              title_sv = $12,
              excerpt_sv = $13,
              body_sv = $14,
              cover_image_url = $15,
              image_alt = $16
        WHERE id = $1`,
      [
        id,
        slug,
        categoryId,
        sourceId,
        merged.sourceUrl,
        merged.title,
        merged.summary,
        merged.body,
        merged.readingTime,
        merged.status,
        publishedAt,
        merged.titleSv,
        merged.excerptSv,
        merged.bodySv ?? null,
        merged.coverImageUrl,
        merged.imageAlt ?? null,
      ],
    )

    // همان قاعدهٔ کسب‌وکار: نشانی قبلی خبر برای ۳۰۱ ثبت می‌شود.
    await rememberSlug('news', id, current.slug, slug)

    await recordAudit({
      request,
      action: 'news.update',
      entityType: 'news',
      entityId: id,
      before: { slug: current.slug, title: current.title, status: current.status },
      after: { slug, title: merged.title, status: merged.status },
    })

    if (merged.status === 'published' && patch.sendPush) {
      await enqueuePushEvent({ query }, {
        entityType: 'news',
        entityId: id,
        triggerKind: 'publish',
        channel: 'news',
        categorySlug: merged.categorySlug,
        pushScope: patch.pushScope ?? 'category',
        title: merged.title,
        body: merged.summary || merged.title,
        targetUrl: `/news/${slug}`,
        imageUrl: merged.coverImageUrl,
        createdByAdminId: request.authUser?.id ?? null,
      })
    }

    return loadNews(id)
  })

  app.delete('/news/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadNewsRow(id)

    // برچسب‌های خبر با ON DELETE CASCADE پاک می‌شوند؛ ردیف اصلی حذف می‌شود.
    await query('DELETE FROM news_articles WHERE id = $1', [id])

    await recordAudit({
      request,
      action: 'news.delete',
      entityType: 'news',
      entityId: id,
      before: { slug: current.slug, title: current.title, status: current.status },
    })

    return { ok: true }
  })

  // --- آگهی‌های کاری -----------------------------------------------------------

  // گزینه‌های فرم: همان جدول‌های مرجع شغل.
  app.get('/jobs-options', async () => {
    const [{ rows: categories }, { rows: cities }] = await Promise.all([
      query('SELECT slug, name_fa FROM job_categories WHERE is_active ORDER BY sort_order, id'),
      query('SELECT slug, name_fa FROM locations WHERE is_active ORDER BY sort_order, id'),
    ])

    return {
      categories: categories.map((row) => ({ slug: row.slug, label: row.name_fa })),
      cities: cities.map((row) => ({ slug: row.slug, label: row.name_fa })),
    }
  })

  app.get('/jobs', async (request) => {
    const filters = parseQuery(jobQuerySchema, {
      q: pickString(request.query.q),
      category: pickString(request.query.category),
      status: pickString(request.query.status),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const params = []
    const conditions = []

    if (filters.q) {
      params.push(`%${filters.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(j.title ILIKE $${params.length} ESCAPE '\\' OR j.description ILIKE $${params.length} ESCAPE '\\' OR j.company_name ILIKE $${params.length} ESCAPE '\\' OR j.slug ILIKE $${params.length} ESCAPE '\\')`,
      )
    }
    if (filters.category) {
      params.push(filters.category)
      conditions.push(`c.slug = $${params.length}`)
    }
    if (filters.status) {
      params.push(filters.status)
      conditions.push(`j.status = $${params.length}`)
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

    const { rows: countRows } = await query(
      `SELECT count(*)::int AS total ${JOB_FROM} ${where}`,
      params,
    )

    const listParams = [...params, filters.limit, filters.offset]
    const { rows } = await query(
      `SELECT ${JOB_SELECT} ${JOB_FROM} ${where}
        ORDER BY j.published_at DESC NULLS LAST, j.id DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return {
      items: rows.map(toAdminJob),
      total: Number(countRows[0].total),
      limit: filters.limit,
      offset: filters.offset,
    }
  })

  app.post('/jobs', async (request, reply) => {
    const data = parseBody(jobSchema, request.body)
    assertJobPublishable(data)

    const categoryId = await jobCategoryId(data.categorySlug)
    const locationId = await jobCityId(data.citySlug)

    let slug
    if (data.slug) {
      const { rows } = await query('SELECT 1 FROM job_ads WHERE slug = $1 LIMIT 1', [data.slug])
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای آگهی دیگری ثبت شده است' })
      slug = data.slug
    } else {
      slug = await uniqueJobSlug(slugifyJobTitle(data.title))
    }

    // وضعیت فعال بدون تاریخ در ویو عمومی دیده نمی‌شود؛ تاریخ همین لحظه.
    const publishedAt =
      data.status === 'active' ? (data.publishedAt ?? new Date().toISOString()) : data.publishedAt

    const { rows } = await query(
      `INSERT INTO job_ads
         (slug, category_id, location_id, title, description, employment_type,
          is_remote, salary_min, salary_max, salary_currency, salary_period,
          company_name, contact_email, apply_url, status, published_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       RETURNING id`,
      [
        slug,
        categoryId,
        locationId,
        data.title,
        data.description,
        JOB_TYPE_TO_DB[data.employmentType],
        data.isRemote,
        data.salaryMin,
        data.salaryMax,
        data.salaryCurrency,
        data.salaryPeriod,
        data.companyName,
        data.contactEmail,
        data.applyUrl,
        data.status,
        publishedAt,
        data.expiresAt,
      ],
    )

    const jobId = rows[0].id
    await recordAudit({
      request,
      action: 'job.create',
      entityType: 'job',
      entityId: jobId,
      after: { slug, title: data.title, status: data.status },
    })

    if (data.status === 'active' && data.sendPush) {
      await enqueuePushEvent({ query }, {
        entityType: 'job',
        entityId: jobId,
        triggerKind: 'publish',
        channel: 'job',
        categorySlug: data.categorySlug,
        citySlug: data.citySlug,
        pushScope: 'category',
        title: `آگهی کاری تازه: ${data.title}`,
        body: data.description,
        targetUrl: `/jobs/${slug}`,
        createdByAdminId: request.authUser?.id ?? null,
      })
    }

    return reply.code(201).send(await loadJob(jobId))
  })

  app.patch('/jobs/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadJobRow(id)
    const raw = request.body ?? {}
    const has = (key) => Object.prototype.hasOwnProperty.call(raw, key)
    const patch = parseBody(jobPatchSchema, raw)

    const merged = {
      title: has('title') ? patch.title : current.title,
      slug: has('slug') ? patch.slug : current.slug,
      categorySlug: has('categorySlug') ? patch.categorySlug : current.category_slug,
      citySlug: has('citySlug') ? patch.citySlug : current.city_slug,
      employmentType: has('employmentType')
        ? patch.employmentType
        : DB_TO_JOB_TYPE[current.employment_type],
      companyName: has('companyName') ? patch.companyName : (current.company_name ?? ''),
      description: has('description') ? patch.description : current.description,
      isRemote: has('isRemote') ? patch.isRemote : current.is_remote,
      salaryMin:
        has('salaryMin')
          ? patch.salaryMin
          : current.salary_min === null
            ? null
            : Number(current.salary_min),
      salaryMax:
        has('salaryMax')
          ? patch.salaryMax
          : current.salary_max === null
            ? null
            : Number(current.salary_max),
      salaryPeriod: has('salaryPeriod') ? patch.salaryPeriod : current.salary_period,
      salaryCurrency: has('salaryCurrency') ? patch.salaryCurrency : current.salary_currency,
      contactEmail: has('contactEmail') ? patch.contactEmail : (current.contact_email ?? null),
      applyUrl: has('applyUrl') ? patch.applyUrl : (current.apply_url ?? null),
      status: has('status') ? patch.status : current.status,
      publishedAt: has('publishedAt')
        ? patch.publishedAt
        : current.published_at
          ? new Date(current.published_at).toISOString()
          : null,
      expiresAt: has('expiresAt')
        ? patch.expiresAt
        : current.expires_at
          ? new Date(current.expires_at).toISOString()
          : null,
    }

    assertJobPublishable(merged)

    const categoryId = await jobCategoryId(merged.categorySlug)
    const locationId = await jobCityId(merged.citySlug)

    let slug = merged.slug
    if (!slug) {
      slug = await uniqueJobSlug(slugifyJobTitle(merged.title), id)
    } else if (slug !== current.slug) {
      const { rows } = await query(
        'SELECT 1 FROM job_ads WHERE slug = $1 AND id <> $2::bigint LIMIT 1',
        [slug, id],
      )
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای آگهی دیگری ثبت شده است' })
    }

    const publishedAt =
      merged.status === 'active' ? (merged.publishedAt ?? new Date().toISOString()) : merged.publishedAt

    await query(
      `UPDATE job_ads
          SET slug = $2,
              category_id = $3,
              location_id = $4,
              title = $5,
              description = $6,
              employment_type = $7,
              is_remote = $8,
              salary_min = $9,
              salary_max = $10,
              salary_currency = $11,
              salary_period = $12,
              company_name = $13,
              contact_email = $14,
              apply_url = $15,
              status = $16,
              published_at = $17,
              expires_at = $18
        WHERE id = $1`,
      [
        id,
        slug,
        categoryId,
        locationId,
        merged.title,
        merged.description,
        JOB_TYPE_TO_DB[merged.employmentType],
        merged.isRemote,
        merged.salaryMin,
        merged.salaryMax,
        merged.salaryCurrency,
        merged.salaryPeriod,
        merged.companyName,
        merged.contactEmail,
        merged.applyUrl,
        merged.status,
        publishedAt,
        merged.expiresAt,
      ],
    )

    await recordAudit({
      request,
      action: 'job.update',
      entityType: 'job',
      entityId: id,
      before: { slug: current.slug, title: current.title, status: current.status },
      after: { slug, title: merged.title, status: merged.status },
    })

    return loadJob(id)
  })

  app.delete('/jobs/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadJobRow(id)

    // زبان‌های آگهی با ON DELETE CASCADE و ارجاع duplicate_of با SET NULL پاک می‌شوند.
    await query('DELETE FROM job_ads WHERE id = $1', [id])

    await recordAudit({
      request,
      action: 'job.delete',
      entityType: 'job',
      entityId: id,
      before: { slug: current.slug, title: current.title, status: current.status },
    })

    return { ok: true }
  })

  // --- آگهی‌های متفرقه ---------------------------------------------------------

  // گزینه‌های فرم: همان جدول‌های مرجع آگهی متفرقه.
  app.get('/classifieds-options', async () => {
    const [{ rows: categories }, { rows: cities }] = await Promise.all([
      query(
        'SELECT slug, name_fa FROM classified_categories WHERE is_active ORDER BY sort_order, id',
      ),
      query('SELECT slug, name_fa FROM locations WHERE is_active ORDER BY sort_order, id'),
    ])

    return {
      categories: categories.map((row) => ({ slug: row.slug, label: row.name_fa })),
      cities: cities.map((row) => ({ slug: row.slug, label: row.name_fa })),
    }
  })

  app.get('/classifieds', async (request) => {
    const filters = parseQuery(classifiedQuerySchema, {
      q: pickString(request.query.q),
      category: pickString(request.query.category),
      status: pickString(request.query.status),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const params = []
    const conditions = []

    if (filters.q) {
      params.push(`%${filters.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(a.title ILIKE $${params.length} ESCAPE '\\' OR a.description ILIKE $${params.length} ESCAPE '\\' OR a.contact_name ILIKE $${params.length} ESCAPE '\\' OR a.slug ILIKE $${params.length} ESCAPE '\\')`,
      )
    }
    if (filters.category) {
      params.push(filters.category)
      conditions.push(`c.slug = $${params.length}`)
    }
    if (filters.status) {
      params.push(filters.status)
      conditions.push(`a.status = $${params.length}`)
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

    const { rows: countRows } = await query(
      `SELECT count(*)::int AS total ${CLASSIFIED_FROM} ${where}`,
      params,
    )

    const listParams = [...params, filters.limit, filters.offset]
    const { rows } = await query(
      `SELECT ${CLASSIFIED_SELECT} ${CLASSIFIED_FROM} ${where}
        ORDER BY a.published_at DESC NULLS LAST, a.id DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return {
      items: rows.map(toAdminClassified),
      total: Number(countRows[0].total),
      limit: filters.limit,
      offset: filters.offset,
    }
  })

  app.post('/classifieds', async (request, reply) => {
    const data = parseBody(classifiedSchema, request.body)
    assertClassifiedPublishable(data)

    const categoryId = await classifiedCategoryId(data.categorySlug)
    const locationId = await classifiedCityId(data.citySlug)

    let slug
    if (data.slug) {
      const { rows } = await query('SELECT 1 FROM classified_ads WHERE slug = $1 LIMIT 1', [data.slug])
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای آگهی دیگری ثبت شده است' })
      slug = data.slug
    } else {
      slug = await uniqueClassifiedSlug(slugifyClassifiedTitle(data.title))
    }

    // وضعیت فعال بدون تاریخ در ویو عمومی دیده نمی‌شود؛ تاریخ همین لحظه.
    const publishedAt =
      data.status === 'active' ? (data.publishedAt ?? new Date().toISOString()) : data.publishedAt

    const { rows } = await query(
      `INSERT INTO classified_ads
         (slug, category_id, location_id, title, description,
          price_amount, price_type, currency,
          contact_name, contact_email, contact_phone,
          status, published_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING id`,
      [
        slug,
        categoryId,
        locationId,
        data.title,
        data.description,
        data.priceAmount,
        data.priceType,
        data.currency,
        data.contactName,
        data.contactEmail,
        data.contactPhone,
        data.status,
        publishedAt,
        data.expiresAt,
      ],
    )

    const classifiedId = rows[0].id
    await recordAudit({
      request,
      action: 'classified.create',
      entityType: 'classified',
      entityId: classifiedId,
      after: { slug, title: data.title, status: data.status },
    })

    if (data.status === 'active' && data.sendPush) {
      await enqueuePushEvent({ query }, {
        entityType: 'classified',
        entityId: classifiedId,
        triggerKind: 'publish',
        channel: 'classified',
        categorySlug: data.categorySlug,
        citySlug: data.citySlug,
        pushScope: 'category',
        title: `آگهی متفرقه تازه: ${data.title}`,
        body: data.description,
        targetUrl: `/classifieds/${slug}`,
        createdByAdminId: request.authUser?.id ?? null,
      })
    }

    return reply.code(201).send(await loadClassified(classifiedId))
  })

  app.patch('/classifieds/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadClassifiedRow(id)
    const raw = request.body ?? {}
    const has = (key) => Object.prototype.hasOwnProperty.call(raw, key)
    const patch = parseBody(classifiedPatchSchema, raw)

    const merged = {
      title: has('title') ? patch.title : current.title,
      slug: has('slug') ? patch.slug : current.slug,
      categorySlug: has('categorySlug') ? patch.categorySlug : current.category_slug,
      citySlug: has('citySlug') ? patch.citySlug : current.city_slug,
      description: has('description') ? patch.description : current.description,
      priceType: has('priceType') ? patch.priceType : current.price_type,
      priceAmount:
        has('priceAmount')
          ? patch.priceAmount
          : current.price_amount === null
            ? null
            : Number(current.price_amount),
      currency: has('currency') ? patch.currency : current.currency,
      contactName: has('contactName') ? patch.contactName : (current.contact_name ?? null),
      contactEmail: has('contactEmail') ? patch.contactEmail : (current.contact_email ?? null),
      contactPhone: has('contactPhone') ? patch.contactPhone : (current.contact_phone ?? null),
      status: has('status') ? patch.status : current.status,
      publishedAt: has('publishedAt')
        ? patch.publishedAt
        : current.published_at
          ? new Date(current.published_at).toISOString()
          : null,
      expiresAt: has('expiresAt')
        ? patch.expiresAt
        : current.expires_at
          ? new Date(current.expires_at).toISOString()
          : null,
    }

    assertClassifiedPublishable(merged)

    const categoryId = await classifiedCategoryId(merged.categorySlug)
    const locationId = await classifiedCityId(merged.citySlug)

    let slug = merged.slug
    if (!slug) {
      slug = await uniqueClassifiedSlug(slugifyClassifiedTitle(merged.title), id)
    } else if (slug !== current.slug) {
      const { rows } = await query(
        'SELECT 1 FROM classified_ads WHERE slug = $1 AND id <> $2::bigint LIMIT 1',
        [slug, id],
      )
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای آگهی دیگری ثبت شده است' })
    }

    const publishedAt =
      merged.status === 'active' ? (merged.publishedAt ?? new Date().toISOString()) : merged.publishedAt

    await query(
      `UPDATE classified_ads
          SET slug = $2,
              category_id = $3,
              location_id = $4,
              title = $5,
              description = $6,
              price_amount = $7,
              price_type = $8,
              currency = $9,
              contact_name = $10,
              contact_email = $11,
              contact_phone = $12,
              status = $13,
              published_at = $14,
              expires_at = $15
        WHERE id = $1`,
      [
        id,
        slug,
        categoryId,
        locationId,
        merged.title,
        merged.description,
        merged.priceAmount,
        merged.priceType,
        merged.currency,
        merged.contactName,
        merged.contactEmail,
        merged.contactPhone,
        merged.status,
        publishedAt,
        merged.expiresAt,
      ],
    )

    await recordAudit({
      request,
      action: 'classified.update',
      entityType: 'classified',
      entityId: id,
      before: { slug: current.slug, title: current.title, status: current.status },
      after: { slug, title: merged.title, status: merged.status },
    })

    return loadClassified(id)
  })

  app.delete('/classifieds/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadClassifiedRow(id)

    // تصاویر آگهی با ON DELETE CASCADE و ارجاع duplicate_of با SET NULL پاک می‌شوند.
    await query('DELETE FROM classified_ads WHERE id = $1', [id])

    await recordAudit({
      request,
      action: 'classified.delete',
      entityType: 'classified',
      entityId: id,
      before: { slug: current.slug, title: current.title, status: current.status },
    })

    return { ok: true }
  })

  // --- تیم و دسترسی‌ها --------------------------------------------------------

  function toTeamMember(row) {
    const openAssigned = Number(row.open_assigned ?? 0)
    return {
      id: String(row.id),
      email: row.email,
      displayName: row.display_name,
      role: row.role,
      status: row.status,
      version: Number(row.version),
      emailVerified: Boolean(row.email_verified_at),
      twoFactorEnabled: Boolean(row.totp_enabled_at),
      lastLoginAt: row.last_login_at,
      createdAt: row.created_at,
      openAssigned,
      assignmentCapacity: config.team.assignmentCapacity,
      atCapacity: openAssigned >= config.team.assignmentCapacity,
    }
  }

  // جست‌وجوی سراسری مشتری: یک تماس تلفنی نباید ادمین را مجبور کند چهار تب
  // را جدا بگردد. نتایج گروه‌بندی‌شده و با لینک مستقیم برمی‌گردند.
  app.get('/search', async (request) => {
    const q = String(pickString(request.query.q) ?? '').trim()
    if (q.length < 2) return { query: q, results: [] }
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`

    const [{ rows: requests }, { rows: advertisers }, { rows: campaigns }, { rows: ads }] =
      await Promise.all([
        query(
          `SELECT id, advertiser_name, contact_name, title, status
             FROM ad_requests
            WHERE advertiser_name ILIKE $1 ESCAPE '\\'
               OR contact_name ILIKE $1 ESCAPE '\\'
               OR contact_email ILIKE $1 ESCAPE '\\'
               OR contact_phone ILIKE $1 ESCAPE '\\'
               OR title ILIKE $1 ESCAPE '\\'
            ORDER BY created_at DESC
            LIMIT 5`,
          [like],
        ),
        query(
          `SELECT id, name, contact_email, website_url
             FROM advertisers
            WHERE name ILIKE $1 ESCAPE '\\'
               OR contact_email ILIKE $1 ESCAPE '\\'
            ORDER BY name
            LIMIT 5`,
          [like],
        ),
        query(
          `SELECT cp.id, cp.name, cp.status, a.name AS advertiser_name
             FROM ad_campaigns cp
             JOIN advertisers a ON a.id = cp.advertiser_id
            WHERE cp.name ILIKE $1 ESCAPE '\\' OR a.name ILIKE $1 ESCAPE '\\'
            ORDER BY cp.created_at DESC
            LIMIT 5`,
          [like],
        ),
        query(
          `SELECT cr.id, cr.title, cr.sponsor, a.name AS advertiser_name
             FROM ad_creatives cr
             JOIN ad_campaigns cp ON cp.id = cr.campaign_id
             JOIN advertisers a ON a.id = cp.advertiser_id
            WHERE cr.deleted_at IS NULL
              AND (cr.title ILIKE $1 ESCAPE '\\' OR cr.sponsor ILIKE $1 ESCAPE '\\'
                   OR a.name ILIKE $1 ESCAPE '\\')
            ORDER BY cr.updated_at DESC
            LIMIT 5`,
          [like],
        ),
      ])

    const encoded = encodeURIComponent(q)
    return {
      query: q,
      results: [
        ...requests.map((row) => ({
          kind: 'request',
          id: String(row.id),
          label: row.title || row.advertiser_name,
          meta: [row.advertiser_name, row.contact_name, row.status].filter(Boolean).join(' · '),
          href: `/ad-requests?q=${encoded}`,
        })),
        ...advertisers.map((row) => ({
          kind: 'advertiser',
          id: String(row.id),
          label: row.name,
          meta: row.contact_email || row.website_url || 'آگهی‌دهنده',
          href: `/advertisers?q=${encoded}`,
        })),
        ...campaigns.map((row) => ({
          kind: 'campaign',
          id: String(row.id),
          label: row.name,
          meta: row.advertiser_name,
          href: `/advertisers?q=${encoded}`,
        })),
        ...ads.map((row) => ({
          kind: 'ad',
          id: String(row.id),
          label: row.title || '(بدون عنوان)',
          meta: row.sponsor || row.advertiser_name,
          href: `/ads?q=${encoded}`,
        })),
      ],
    }
  })

  app.get('/team', async (request) => {
    const filters = parseQuery(teamQuerySchema, {
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const { rows } = await query(
      `SELECT u.id, u.email, u.display_name, u.role, u.status, u.version,
              u.email_verified_at, u.totp_enabled_at, u.last_login_at, u.created_at,
              (SELECT count(*)::int
                 FROM ad_requests r
                WHERE r.assigned_to = u.id
                  AND r.status IN ('pending', 'needs_info')) AS open_assigned,
              ${TOTAL_COLUMN}
         FROM users u
        WHERE u.role IN ('admin', 'moderator', 'finance')
          AND u.status <> 'deleted'
        ORDER BY u.role, u.display_name, u.id DESC
        LIMIT $1 OFFSET $2`,
      [filters.limit, filters.offset],
    )

    return listResponse(rows, {
      limit: filters.limit,
      offset: filters.offset,
      map: toTeamMember,
      count: countTotal({
        from: 'users u',
        where: "WHERE u.role IN ('admin', 'moderator', 'finance') AND u.status <> 'deleted'",
      }),
    })
  })

  // تغییر نقش/وضعیت با یک نشست قدیمی انجام نمی‌شود؛ پنجره‌ی تأیید مجدد لازم است.
  app.patch('/team/:id', { preHandler: requireStepUp() }, async (request) => {
    const id = parseId(request.params.id)
    const data = parseBody(teamPatchSchema, request.body ?? {})
    if (!data.role && !data.status) throw unprocessable({ role: 'حداقل یک تغییر لازم است' })
    // درخواست‌دهنده همیشه admin است؛ هر تغییر نقش خود به غیر admin (حتی moderator/finance)
    // دسترسی مدیریتی را می‌گیرد و اگر آخرین admin باشد پنل بی‌مدیر می‌ماند.
    if (
      id === String(request.authUser.id) &&
      (data.status === 'suspended' || (data.role && data.role !== 'admin'))
    ) {
      throw new HttpError(409, 'نمی‌توانید دسترسی حساب خودتان را حذف کنید', { code: 'self_lockout' })
    }

    const updatedMember = await withTransaction(async (client) => {
      const runQuery = (sql, params) => client.query(sql, params)
      const { rows: currentRows } = await runQuery(
        'SELECT id, email, display_name, role, status, version, email_verified_at FROM users WHERE id = $1 FOR UPDATE',
        [id],
      )
      const current = currentRows[0]
      if (!current) throw new HttpError(404, 'این کاربر پیدا نشد', { code: 'not_found' })
      if (current.status === 'deleted') {
        throw new HttpError(409, 'این حساب حذف شده و قابل تغییر نیست', { code: 'account_deleted' })
      }
      if (Number(data.version) !== Number(current.version)) {
        throw new HttpError(409, 'این کاربر هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
          code: 'stale_version',
        })
      }

      const targetRole = data.role ?? current.role
      const targetStatus = data.status ?? current.status
      const isStaffRole = ['admin', 'moderator', 'finance'].includes(targetRole)
      if (isStaffRole && targetRole !== current.role && !current.email_verified_at) {
        throw unprocessable({ role: 'پیش از اعطای دسترسی مدیریتی، ایمیل کاربر باید تأیید شده باشد' })
      }
      if (isStaffRole && targetStatus !== 'active' && data.role && data.role !== current.role) {
        throw unprocessable({ status: 'فقط حساب فعال می‌تواند نقش مدیریتی بگیرد' })
      }

      const { rows } = await runQuery(
        `UPDATE users
            SET role = COALESCE($2, role), status = COALESCE($3, status),
                version = version + 1, updated_at = now()
          WHERE id = $1 AND version = $4
          RETURNING id, email, display_name, role, status, version, email_verified_at, totp_enabled_at, last_login_at, created_at`,
        [id, data.role ?? null, data.status ?? null, data.version],
      )
      if (!rows[0]) {
        throw new HttpError(409, 'این کاربر هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
          code: 'stale_version',
        })
      }

      if (targetStatus === 'suspended' || targetRole !== current.role) {
        await revokeAllSessions(id, { runQuery })
        await runQuery('DELETE FROM two_factor_challenges WHERE user_id = $1', [id])
        await runQuery('DELETE FROM account_tokens WHERE user_id = $1', [id])
      }

      await recordAudit({
        client,
        request,
        action: 'team.update',
        entityType: 'user',
        entityId: id,
        before: current,
        after: rows[0],
      })
      return toTeamMember(rows[0])
    })

    return updatedMember
  })

  // --- تاریخچه تغییرات --------------------------------------------------------

  const mapAuditRow = (row) => ({
    id: String(row.id),
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    actor: row.actor_user_id
      ? { id: String(row.actor_user_id), email: row.actor_email, name: row.actor_name }
      : null,
    before: row.before_data,
    after: row.after_data,
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
    createdAt: row.created_at,
  })

  app.get('/audit', async (request) => {
    const filters = parseQuery(auditQuerySchema, {
      entityType: pickString(request.query.entityType),
      entityId: pickString(request.query.entityId),
      actor: pickString(request.query.actor),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
      mode: pickString(request.query.mode) ?? 'offset',
      cursor: pickString(request.query.cursor),
    })
    const params = []
    const conditions = []
    if (filters.entityType) {
      params.push(filters.entityType)
      conditions.push(`l.entity_type = $${params.length}`)
    }
    if (filters.entityId) {
      params.push(filters.entityId)
      conditions.push(`l.entity_id = $${params.length}`)
    }
    if (filters.actor) {
      params.push(filters.actor)
      conditions.push(`l.actor_user_id = $${params.length}`)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

    // keyset برای تاریخچه‌ی حجیم: بدون COUNT(*) و بدون offset عمیق.
    if (filters.mode === 'cursor' || filters.cursor) {
      const keys = filters.cursor ? decodeCursor(filters.cursor) : null
      const cursorParams = [...params]
      let keyset = ''
      if (keys) {
        cursorParams.push(keys.createdAt, keys.id)
        const c = cursorParams.length - 1
        const d = cursorParams.length
        keyset = `(date_trunc('milliseconds', l.created_at), l.id) < ($${c}::timestamptz, $${d}::bigint)`
      }
      cursorParams.push(filters.limit + 1)
      const l = cursorParams.length
      const cursorWhere = keyset ? (where ? `${where} AND ${keyset}` : `WHERE ${keyset}`) : where
      const { rows } = await query(
        `SELECT l.*, u.email AS actor_email, u.display_name AS actor_name
           FROM admin_audit_log l
           LEFT JOIN users u ON u.id = l.actor_user_id
          ${cursorWhere}
          ORDER BY date_trunc('milliseconds', l.created_at) DESC, l.id DESC
          LIMIT $${l}`,
        cursorParams,
      )
      return cursorPage(rows, {
        limit: filters.limit,
        map: mapAuditRow,
        cursorOf: (row) =>
          encodeCursor([new Date(row.created_at).toISOString(), String(row.id)]),
      })
    }

    const listParams = [...params, filters.limit, filters.offset]
    const { rows } = await query(
      `SELECT l.*, u.email AS actor_email, u.display_name AS actor_name, ${TOTAL_COLUMN}
         FROM admin_audit_log l
         LEFT JOIN users u ON u.id = l.actor_user_id
         ${where}
        ORDER BY l.created_at DESC, l.id DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return listResponse(rows, {
      limit: filters.limit,
      offset: filters.offset,
      map: mapAuditRow,
      count: countTotal({ from: 'admin_audit_log l', where, params }),
    })
  })

  // --- صندوق اعلان‌ها (outbox) ------------------------------------------------

  // فقط admin: allowlist سیاست دسترسی هیچ‌کدام از این دو مسیر را برای
  // moderator/finance باز نکرده است، چون گیرنده‌ها ایمیل واقعی کاربران‌اند.
  app.get('/notifications', async (request) => {
    const filters = parseQuery(outboxQuerySchema, {
      status: pickString(request.query.status),
      template: pickString(request.query.template),
      q: pickString(request.query.q),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const [list, summary] = await Promise.all([
      listOutboxNotifications(filters),
      outboxSummary(),
    ])

    return {
      ...list,
      summary,
      // وضعیت واقعی transport برای هشدار پنل: با `log` هیچ ایمیل واقعی نمی‌رود.
      delivery: {
        transport: config.notifications.transport,
        maxAttempts: config.notifications.maxAttempts,
      },
    }
  })

  // ارسال دوبارهٔ دستی؛ فقط failed/skipped، با همان dispatcher و ثبت در audit.
  app.post('/notifications/:id/retry', async (request) => {
    const id = parseId(request.params.id)
    return retryOutboxNotification({ id, request, logger: request.log })
  })

  // --- کیفیت جست‌وجوی عمومی ---------------------------------------------------

  // فقط admin: متن جست‌وجوی کاربران است و مبنای تصمیم محتوایی (دسته/مترادف
  // تازه) می‌شود؛ ناظر/مالی به آن نیاز ندارند.
  app.get('/search-gaps', async (request) => {
    const filters = parseQuery(searchGapsQuerySchema, {
      scope: pickString(request.query.scope),
      days: pickString(request.query.days),
      limit: pickString(request.query.limit),
    })
    return listSearchGaps(filters)
  })

  // --- گزارش عملکرد تبلیغات ---------------------------------------------------

  function reportFilters(request) {
    const parsed = parseQuery(reportQuerySchema, {
      from: pickString(request.query.from),
      to: pickString(request.query.to),
      campaignId: pickString(request.query.campaignId),
    })
    const to = parsed.to ?? new Date().toISOString().slice(0, 10)
    const from =
      parsed.from ?? new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10)
    if (Date.parse(to) < Date.parse(from)) {
      throw new HttpError(422, 'بازه تاریخ معتبر نیست', {
        code: 'validation_failed',
        fields: { from: 'تاریخ شروع باید قبل از پایان باشد' },
      })
    }
    if (Date.parse(to) - Date.parse(from) > 366 * 86_400_000) {
      throw new HttpError(422, 'بازه تاریخ حداکثر ۳۶۶ روز مجاز است', {
        code: 'validation_failed',
        fields: { to: 'بازه گزارش حداکثر یک سال (۳۶۶ روز) است' },
      })
    }
    return { from, to, campaignId: parsed.campaignId }
  }

  async function loadReport(request) {
    const filters = reportFilters(request)
    const params = [filters.from, filters.to]
    let campaignFilter = ''
    if (filters.campaignId) {
      params.push(filters.campaignId)
      campaignFilter = `AND s.campaign_id = $${params.length}`
    }
    const base = `FROM ad_stats_daily s WHERE s.day BETWEEN $1::date AND $2::date ${campaignFilter}`

    // چهار aggregate روی یک اتصال و سریال اجرا می‌شوند: هر گزارش حداکثر یک
    // اتصال از pool می‌گیرد، با timeout کوتاه و کش کوتاه بر اساس همان بازه.
    const cacheKey = `${filters.from}|${filters.to}|${filters.campaignId ?? ''}`
    const result = await reportGuard.run(cacheKey, async (client) => {
      const totalsRows = await client.query(
        `SELECT COALESCE(sum(s.impressions), 0)::bigint AS impressions,
                COALESCE(sum(s.clicks), 0)::bigint AS clicks ${base}`,
        params,
      )
      const series = await client.query(
        `SELECT s.day::text AS day, sum(s.impressions)::bigint AS impressions,
                sum(s.clicks)::bigint AS clicks
           ${base} GROUP BY s.day ORDER BY s.day`,
        params,
      )
      const campaigns = await client.query(
        `SELECT cp.id, cp.name, a.name AS advertiser_name,
                sum(s.impressions)::bigint AS impressions, sum(s.clicks)::bigint AS clicks
           FROM ad_stats_daily s
           JOIN ad_campaigns cp ON cp.id = s.campaign_id
           JOIN advertisers a ON a.id = cp.advertiser_id
          WHERE s.day BETWEEN $1::date AND $2::date ${campaignFilter}
          GROUP BY cp.id, cp.name, a.name
          ORDER BY impressions DESC, cp.id DESC`,
        params,
      )
      const placements = await client.query(
        `SELECT p.code, p.label_fa,
                sum(s.impressions)::bigint AS impressions, sum(s.clicks)::bigint AS clicks
           FROM ad_stats_daily s
           JOIN ad_placements p ON p.id = s.placement_id
          WHERE s.day BETWEEN $1::date AND $2::date ${campaignFilter}
          GROUP BY p.code, p.label_fa
          ORDER BY impressions DESC, p.code`,
        params,
      )
      // کارایی هر کریتیو (تصویر/متن) جدا از کمپین؛ پایه A/B و انتخاب خلاقانه.
      const creatives = await client.query(
        `SELECT cr.id, cr.title, cr.type, cp.id AS campaign_id, cp.name AS campaign_name,
                sum(s.impressions)::bigint AS impressions, sum(s.clicks)::bigint AS clicks
           FROM ad_stats_daily s
           JOIN ad_creatives cr ON cr.id = s.creative_id
           JOIN ad_campaigns cp ON cp.id = s.campaign_id
          WHERE s.day BETWEEN $1::date AND $2::date ${campaignFilter}
          GROUP BY cr.id, cr.title, cr.type, cp.id, cp.name
          ORDER BY impressions DESC, cr.id`,
        params,
      )
      // رویدادهای ردشده (تکراری/بالای سقف روزانه) برای پرچم «CTR مشکوک».
      const integrity = await client.query(
        `SELECT campaign_id, sum(deduped)::int AS deduped, sum(capped)::int AS capped
           FROM ad_event_integrity
          WHERE day BETWEEN $1::date AND $2::date
          GROUP BY campaign_id`,
        params.slice(0, 2),
      )
      // درآمد از مبلغ توافق‌شده درخواست‌های تأییدشده در همان بازه می‌آید.
      const revenue = await client.query(
        `SELECT p.code, p.label_fa,
                count(*)::int AS deals,
                COALESCE(sum(r.agreed_amount), 0)::numeric AS amount
           FROM ad_requests r
           JOIN ad_placements p ON p.code = r.placement_code
          WHERE r.status = 'approved'
            AND r.reviewed_at::date BETWEEN $1::date AND $2::date
          GROUP BY p.code, p.label_fa
          ORDER BY amount DESC, p.code`,
        params.slice(0, 2),
      )

      return {
        totalsRows: totalsRows.rows,
        series: series.rows,
        campaigns: campaigns.rows,
        placements: placements.rows,
        creatives: creatives.rows,
        integrity: integrity.rows,
        revenue: revenue.rows,
      }
    })

    const { totalsRows, series, campaigns, placements, creatives, integrity, revenue } = result
    // aggregate بدون GROUP BY همیشه یک ردیف برمی‌گرداند و هر دو ستون COALESCE دارند.
    const impressions = Number(totalsRows[0].impressions)
    const clicks = Number(totalsRows[0].clicks)
    const integrityByCampaign = new Map(
      integrity.map((row) => [String(row.campaign_id), Number(row.deduped) + Number(row.capped)]),
    )
    return {
      from: filters.from,
      to: filters.to,
      campaignId: filters.campaignId ?? null,
      totals: {
        impressions,
        clicks,
        ctr: impressions ? Number(((clicks / impressions) * 100).toFixed(2)) : 0,
      },
      series: series.map((row) => ({
        day: row.day,
        impressions: Number(row.impressions),
        clicks: Number(row.clicks),
      })),
      campaigns: campaigns.map((row) => {
        const campaignImpressions = Number(row.impressions)
        const campaignClicks = Number(row.clicks)
        const ctr = campaignImpressions
          ? Number(((campaignClicks / campaignImpressions) * 100).toFixed(2))
          : 0
        const rejected = integrityByCampaign.get(String(row.id)) ?? 0
        return {
          id: String(row.id),
          name: row.name,
          advertiserName: row.advertiser_name,
          impressions: campaignImpressions,
          clicks: campaignClicks,
          ctr,
          rejectedEvents: rejected,
          // نرخ کلیک غیرمعمول یا رویداد ردشده = نیاز به بررسی، نه گزارش قطعی.
          suspicious: rejected > 0 || (campaignImpressions >= 200 && ctr >= 15),
        }
      }),
      placements: placements.map((row) => ({
        code: row.code,
        label: row.label_fa,
        impressions: Number(row.impressions),
        clicks: Number(row.clicks),
        ctr: Number(row.impressions) ? Number(((Number(row.clicks) / Number(row.impressions)) * 100).toFixed(2)) : 0,
      })),
      creatives: creatives.map((row) => ({
        id: String(row.id),
        title: row.title ?? '',
        type: creativeTypeSlug(row.type),
        campaignId: String(row.campaign_id),
        campaignName: row.campaign_name,
        impressions: Number(row.impressions),
        clicks: Number(row.clicks),
        ctr: Number(row.impressions) ? Number(((Number(row.clicks) / Number(row.impressions)) * 100).toFixed(2)) : 0,
      })),
      revenue: {
        total: revenue.reduce((sum, row) => sum + Number(row.amount), 0),
        byPlacement: revenue.map((row) => ({
          code: row.code,
          label: row.label_fa,
          deals: Number(row.deals),
          amount: Number(row.amount),
        })),
      },
    }
  }

  // گزارش چند aggregate سنگین روی پنجره تاریخ اجرا می‌کند؛ سقف نرخ مسیر از
  // حلقه/کلیک تکراری پنل جلوی فشار روی دیتابیس را می‌گیرد.
  app.get(
    '/reports/ads',
    { config: { rateLimit: config.rateLimits.adReport } },
    async (request) => loadReport(request),
  )

  // خروجی CSV داده‌ی تجاری را یک‌جا بیرون می‌برد؛ تأیید مجدد هویت لازم است.
  app.get(
    '/reports/ads/export.csv',
    { config: { rateLimit: config.rateLimits.adReportExport }, preHandler: requireStepUp() },
    async (request, reply) => {
    const report = await loadReport(request)
    // خروجی CSV هم نقل‌قول می‌شود و هم فرمول‌های اکسل خنثی می‌شوند.
    const escape = (value) => csvCell(value)
    // سلول‌ها یا عددند یا رشتهٔ تاریخ روز؛ undefined هرگز به این تابع نمی‌رسد.
    const format = (value) =>
      typeof value === 'number' ? (Number.isInteger(value) ? String(value) : value.toFixed(2)) : String(value)
    const lines = [
      ['day', 'impressions', 'clicks', 'ctr'].map(escape).join(','),
      // sum() در Postgres رشته برمی‌گرداند؛ بدون تبدیل، ستون ctr برای روز بدون
      // نمایش «NaN» می‌شد چون '0' در JS راست‌ارز است.
      ...report.series.map((row) => {
        const impressions = Number(row.impressions)
        const clicks = Number(row.clicks)
        return [row.day, impressions, clicks, impressions ? (clicks / impressions) * 100 : 0]
          .map((value) => escape(format(value)))
          .join(',')
      }),
      '',
      ['campaign', 'impressions', 'clicks', 'ctr', 'rejected_events'].map(escape).join(','),
      ...report.campaigns.map((row) =>
        [row.name, row.impressions, row.clicks, row.ctr, row.rejectedEvents].map(escape).join(','),
      ),
      '',
      ['creative', 'campaign', 'impressions', 'clicks', 'ctr'].map(escape).join(','),
      ...report.creatives.map((row) =>
        [row.title || row.id, row.campaignName, row.impressions, row.clicks, row.ctr]
          .map(escape)
          .join(','),
      ),
      '',
      ['placement', 'deals', 'revenue'].map(escape).join(','),
      ...report.revenue.byPlacement.map((row) =>
        [row.label, row.deals, row.amount].map(escape).join(','),
      ),
    ]
    reply.header('Content-Type', 'text/csv; charset=utf-8')
    reply.header('Content-Disposition', `attachment; filename="ad-report-${report.from}-${report.to}.csv"`)
    return `\uFEFF${lines.join('\n')}`
  })

  // --- مدیریت پوش نوتیفیکیشن (آمار دستگاه‌ها، رویدادها و ارسال دستی) ---
  app.get('/push/overview', async () => getPushOverview())

  app.get('/push/events', async (request) => {
    const pushEventsQuery = z.object({
      channel: z.enum(['news', 'job', 'classified', 'all']).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      offset: z.coerce.number().int().min(0).max(100_000).default(0),
    })
    const q = parseQuery(pushEventsQuery, request.query)
    return listPushEvents(q)
  })

  app.post(
    '/push/broadcast',
    { preHandler: requireStepUp(), config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } },
    async (request, reply) => {
      const broadcastSchema = z
        .object({
          title: z
            .string()
            .transform((v) => sanitizePlainText(v))
            .refine((v) => v.length >= 2 && v.length <= 160, 'عنوان اعلان باید بین ۲ و ۱۶۰ نویسه باشد'),
          body: z
            .string()
            .transform((v) => sanitizePlainText(v))
            .refine((v) => v.length >= 2 && v.length <= 400, 'متن اعلان باید بین ۲ و ۴۰۰ نویسه باشد'),
          channel: z.enum(['all', 'news', 'job', 'classified']).default('news'),
          categorySlug: nullableSlug.optional().default(null),
          targetUrl: z
            .string()
            .trim()
            .regex(/^\/[A-Za-z0-9_./?&=%-]*$/, 'نشانی مقصد باید مسیر داخلی باشد (شروع با /)')
            .default('/news'),
        })
        .strict()

      const data = parseBody(broadcastSchema, request.body)
      const event = await enqueuePushEvent(
        { query },
        {
          entityType: 'broadcast',
          entityId: null,
          triggerKind: 'broadcast',
          channel: data.channel,
          categorySlug: data.channel === 'all' ? null : data.categorySlug,
          pushScope: data.channel === 'all' ? 'all' : data.categorySlug ? 'category' : 'urgent',
          title: data.title,
          body: data.body,
          targetUrl: data.targetUrl,
          createdByAdminId: request.authUser?.id ?? null,
        },
      )

      const dispatch = await dispatchPushEventsBatch({ logger: request.log, maxBatches: 2 })
      await recordAudit({
        request,
        action: 'push.broadcast',
        entityType: 'push',
        entityId: event?.id ?? null,
        after: { channel: data.channel, title: data.title, targetUrl: data.targetUrl },
      })

      return reply.code(201).send({ event, dispatch })
    },
  )

  // تنظیمات نسخهٔ اپلیکیشن‌های موبایل (iOS / Android) برای Soft/Force Update و نگهداری.
  app.get('/app-config', { preHandler: requireRole('admin') }, async () => {
    const map = await loadAllAppConfigs({ bypassCache: true })
    return { items: [map.ios, map.android] }
  })

  app.patch('/app-config/:platform', { preHandler: requireRole('admin') }, async (request) => {
    const platform = String(request.params?.platform ?? '').trim().toLowerCase()
    const nullableText = (max) =>
      z
        .union([z.string(), z.null()])
        .transform((value) => (value === null ? null : sanitizePlainText(value) || null))
        .refine((value) => value === null || value.length <= max, `حداکثر ${max} نویسه مجاز است`)

    const bodySchema = z
      .object({
        minSupportedVersion: z
          .string()
          .trim()
          .regex(SEMVER_PATTERN, 'فرمت نسخه باید X.Y.Z باشد')
          .optional(),
        latestVersion: z
          .string()
          .trim()
          .regex(SEMVER_PATTERN, 'فرمت نسخه باید X.Y.Z باشد')
          .optional(),
        storeUrl: z
          .union([z.string(), z.null()])
          .transform((value) => (value === null ? null : value.trim() || null))
          .optional(),
        updateMessage: nullableText(300).optional(),
        maintenance: z.boolean().optional(),
        maintenanceMessage: nullableText(300).optional(),
      })
      .strict()

    const patch = parseBody(bodySchema, request.body)
    const before = await loadAllAppConfigs({ bypassCache: true })
    const updated = await updateAppConfig(platform, patch, request.authUser?.id ?? null)

    await recordAudit({
      request,
      action: 'app_config.update',
      entityType: 'app_config',
      entityId: null,
      before: before[platform] ?? null,
      after: updated,
    })

    return updated
  })
}
