import { z } from 'zod'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import { config } from '../config.js'
import { query } from '../db/pool.js'
import { HttpError } from '../lib/httpError.js'
import { parseBody, SLUG_PATTERN } from '../lib/queryParams.js'
import { normalizeEmail, sanitizeHttpUrl, sanitizePlainText } from '../lib/sanitize.js'
import { assertCreativeConsistent } from '../lib/adCreative.js'
import { placementFormatError } from '../lib/placements.js'

// ثبت درخواست تبلیغات از سایت.
// هیچ آگهی‌ای اینجا مستقیم به کمپین/کریتیو تبدیل نمی‌شود؛ فقط یک ردیف pending
// در ad_requests ساخته می‌شود و مدیر در پنل آن را تأیید یا رد می‌کند.

const text = (max) =>
  z
    .string()
    .transform((value) => sanitizePlainText(value))
    .refine((value) => value.length <= max, `حداکثر ${max} نویسه مجاز است`)

// فیلد اختیاری هم null صریح (فرم سایت) و هم کلید نیامده (کلاینت‌های دیگر) را
// می‌پذیرد؛ default صریح برای Zod 4 لازم است تا کلید غایب خطا نشود.
const optionalText = (max) =>
  z
    .union([z.string(), z.null(), z.undefined()])
    .transform((value) => {
      if (value === null || value === undefined) return null
      const sanitized = sanitizePlainText(value)
      return sanitized ? sanitized : null
    })
    .refine((value) => value === null || value.length <= max, `حداکثر ${max} نویسه مجاز است`)
    .default(null)

const optionalUrl = z
  .string()
  .transform((value) => sanitizeHttpUrl(value))
  .refine((value) => value.length <= 2048, 'نشانی طولانی‌تر از حد مجاز است')
  .refine((value) => /^https?:\/\/[^\s]+$/i.test(value), 'نشانی باید با http:// یا https:// شروع شود')

// تصویر فقط از آپلود خود سایت یا یک نشانی http(s) پذیرفته می‌شود؛ مسیر داخلی
// پنل ادمین (`/api/media/ads/...`) برای ثبت عمومی معتبر نیست.
const PUBLIC_UPLOADED_IMAGE_PATH =
  /^\/api\/media\/ad-requests\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$/i

const nullableImageUrl = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((value) => {
    if (value === null || value === undefined) return null
    const trimmed = sanitizeHttpUrl(value)
    return trimmed === '' ? null : trimmed
  })
  .refine(
    (value) => value === null || value.length <= 2048,
    'نشانی تصویر طولانی‌تر از حد مجاز است',
  )
  .refine(
    (value) => value === null || /^https?:\/\/[^\s]+$/i.test(value) || PUBLIC_UPLOADED_IMAGE_PATH.test(value),
    'نشانی تصویر معتبر نیست؛ فایل را از همین فرم آپلود کنید',
  )
  .default(null)

const nullableDimension = z
  .union([z.number(), z.string(), z.null(), z.undefined()])
  .transform((value) => (value === null || value === undefined || value === '' ? null : Number(value)))
  .refine(
    (value) => value === null || (Number.isInteger(value) && value > 0 && value <= 10000),
    'ابعاد تصویر معتبر نیست',
  )
  .default(null)

const optionalEmail = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((value) => {
    const trimmed = value ? value.trim() : ''
    return trimmed ? normalizeEmail(trimmed) : null
  })
  .refine(
    (value) =>
      value === null ||
      (value.length >= 6 && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)),
    'ایمیل معتبر نیست',
  )
  .default(null)

// شماره تماس آزاد است (ممکن است شماره سوئدی، ایرانی یا واتس‌اپ باشد)؛ فقط
// کاراکترهای متعارف تلفن پذیرفته می‌شوند تا در فیلد تماس پنل درست دیده شود.
const optionalPhone = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((value) => {
    const sanitized = value ? sanitizePlainText(value) : ''
    return sanitized ? sanitized : null
  })
  .refine(
    (value) => value === null || /^[+\d][\d\s()-]{5,31}$/.test(value),
    'شماره تماس معتبر نیست',
  )
  .default(null)

const adRequestSchema = z
  .object({
    // فرم تماس عمومی؛ بعد از تماس، جایگاه و محتوای آگهی در پنل تکمیل می‌شود.
    advertiserName: text(120).refine((value) => value.length >= 2, 'نام شرکت را وارد کنید'),
    contactName: text(120).refine((value) => value.length >= 2, 'نام را وارد کنید'),
    contactEmail: optionalEmail,
    contactPhone: optionalPhone,
    message: optionalText(1000),

    // فیلدهای اختیاری برای سازگاری با کلاینت‌های قدیمی و تکمیل دستی در پنل.
    placementCode: z.string().regex(SLUG_PATTERN, 'جایگاه تبلیغ معتبر نیست').optional(),
    type: z.enum(['banner', 'sponsored-card', 'text-link']).optional(),
    title: optionalText(200),
    description: optionalText(600),
    sponsor: optionalText(120),
    imageUrl: nullableImageUrl,
    imageWidth: nullableDimension,
    imageHeight: nullableDimension,
    targetUrl: optionalUrl.optional(),
    ctaLabel: optionalText(40),
  })
  // هر کلید ناشناخته کل بدنه را ۴۲۲ می‌کند؛ فرم عمومی فقط همان پنج فیلد را
  // می‌فرستد و فیلدهای قدیمی بالا صریحاً مجاز شده‌اند.
  .strict()
  .refine(
    (data) => Boolean(data.contactEmail || data.contactPhone),
    { path: ['contactPhone'], message: 'شماره تلفن یا ایمیل را وارد کنید' },
  )

function unprocessable(fields) {
  return new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}

export async function adRequestsRoutes(app) {
  app.addHook('onSend', async (_request, reply) => {
    // درخواست‌ها داده خصوصی‌اند و نباید کش شوند.
    reply.header('Cache-Control', 'no-store')
  })

  app.post(
    '/',
    {
      // ارسال عمومی است؛ سقف پایین جلوی اسپم صف بازبینی را می‌گیرد.
      config: { rateLimit: { max: 10, timeWindow: '10 minutes', keyGenerator: ipRateLimitKey } },
    },
    async (request, reply) => {
      const data = parseBody(adRequestSchema, request.body)

      let placement = null
      if (data.placementCode) {
        const { rows: placements } = await query(
          'SELECT code, label_fa, allowed_types FROM ad_placements WHERE code = $1 AND is_active',
          [data.placementCode],
        )
        placement = placements[0] ?? null
        if (!placement) {
          throw unprocessable({ placementCode: 'این جایگاه وجود ندارد یا غیرفعال است' })
        }

        // سازگاری قالب فقط وقتی معنا دارد که کلاینت جایگاه/قالب فرستاده باشد.
        if (data.type) {
          const formatError = placementFormatError([placement], data.type)
          if (formatError) throw unprocessable({ type: formatError })
          assertCreativeConsistent(data, { requireContent: true })
        }
      } else if (data.type || data.imageUrl) {
        assertCreativeConsistent(data, { requireContent: false })
      }

      // درخواست تکراری: همان تماس (ایمیل یا تلفن) برای همان جایگاه در ۲۴ ساعت
      // اخیر. ردیف تازه باز هم ثبت می‌شود ولی برای بازبین علامت می‌خورد.
      const { rows: priorRows } = await query(
        `SELECT id
           FROM ad_requests
          WHERE (
                  ($1::text IS NOT NULL AND contact_email = $1)
                  OR ($2::text IS NOT NULL AND contact_phone = $2)
                )
            AND placement_code IS NOT DISTINCT FROM $3::text
            AND status IN ('pending', 'needs_info', 'approved')
            AND created_at > now() - interval '24 hours'
          ORDER BY created_at DESC
          LIMIT 1`,
        [data.contactEmail, data.contactPhone, data.placementCode ?? null],
      )
      const duplicateOf = priorRows[0]?.id ?? null

      const { rows } = await query(
        `INSERT INTO ad_requests
           (advertiser_name, contact_name, contact_email, contact_phone, message,
            placement_code, type, title, description, sponsor, image_url,
            image_width, image_height, target_url, cta_label, duplicate_of)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         RETURNING id, status, public_token, created_at`,
        [
          data.advertiserName,
          data.contactName,
          data.contactEmail,
          data.contactPhone,
          data.message,
          data.placementCode ?? null,
          data.type === 'sponsored-card' ? 'sponsored_card' : data.type === 'text-link' ? 'text_link' : data.type ?? null,
          data.title,
          data.description,
          data.sponsor,
          data.imageUrl,
          data.imageWidth,
          data.imageHeight,
          data.targetUrl ?? null,
          data.ctaLabel,
          duplicateOf,
        ],
      )

      return reply.code(201).send({
        id: String(rows[0].id),
        status: rows[0].status,
        placement: placement?.code ?? null,
        placementLabel: placement?.label_fa ?? null,
        createdAt: new Date(rows[0].created_at).toISOString(),
        statusToken: rows[0].public_token,
        duplicate: duplicateOf !== null,
        message: duplicateOf
          ? 'این درخواست مشابه درخواست قبلی شماست و برای بررسی اولویت‌دار علامت خورد.'
          : 'درخواست شما ثبت شد؛ بعد از تماس تیم تبلیغات، جایگاه و جزئیات با هم نهایی می‌شود.',
      })
    },
  )

  // پیگیری عمومی با توکن غیرقابل‌حدس؛ هیچ ایمیل/یادداشت داخلی برنمی‌گردد.
  // سقف نرخ مخصوص همین مسیر: توکن bearer است و نباید قابل شمارش باشد.
  app.get(
    '/status/:token',
    { config: { rateLimit: { ...config.adRequests.statusRateLimit, keyGenerator: ipRateLimitKey } } },
    async (request) => {
    const token = String(request.params.token)
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) {
      throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
    }
    const { rows } = await query(
      `SELECT r.advertiser_name, r.title, r.message, r.status, r.review_note,
              r.rejection_reason, r.created_at, r.reviewed_at,
              p.label_fa AS placement_label
         FROM ad_requests r
         LEFT JOIN ad_placements p ON p.code = r.placement_code
        WHERE r.public_token = $1`,
      [token],
    )
    const row = rows[0]
    if (!row) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
    return {
      advertiserName: row.advertiser_name,
      title: row.title ?? '',
      message: row.message ?? '',
      status: row.status,
      reviewNote: row.review_note ?? '',
      rejectionReason: row.rejection_reason ?? '',
      placementLabel: row.placement_label ?? null,
      createdAt: row.created_at,
      reviewedAt: row.reviewed_at,
    }
  })
}
