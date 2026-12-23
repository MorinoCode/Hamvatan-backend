import { createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { config } from '../config.js'
import { pool, query } from '../db/pool.js'
import { recordAudit } from '../lib/audit.js'
import { HttpError } from '../lib/httpError.js'
import { parseBody, SLUG_PATTERN } from '../lib/queryParams.js'
import { CoverImageError, ingestCoverImage } from '../lib/ingestImage.js'
import { sanitizeHttpUrl, sanitizePlainText } from '../lib/sanitize.js'

// دریافت خبر از ابزار خبرخوان/مترجم (v2). ابزار خبر منبع را می‌خواند، به فارسی
// ترجمه می‌کند و همین‌جا POST می‌کند. خبر با وضعیت «در انتظار بازبینی»
// (pending) ذخیره می‌شود و فقط پس از تأیید مدیر در پنل منتشر می‌شود؛ مگر
// auto-publish همان ابزار روشن باشد.
//
// چرا مسیر جدا از /api/admin/news: مسیر پنل به کوکی نشست، نقش مدیریتی و هدر
// ضد CSRF (و در تولید 2FA) وابسته است و برای ماشین شکننده است. اینجا هر ابزار
// کلید خودش را در هدر X-Ingest-Key می‌فرستد (جدول news_ingest_clients، فقط
// hash). کلید env (NEWS_INGEST_KEY) پشتیبان است؛ بدون هیچ کلیدی مسیر با ۵۰۳
// بسته است تا هرگز ناخواسته باز نشود.
//
// ضدتکرار: (ابزار، externalId). کاور از نشانی منبع دانلود، به WebP تبدیل و در
// R2/S3 یا دیسک ذخیره می‌شود (lib/ingestImage.js).

const INGEST_HEADER = 'x-ingest-key'
const MAX_BODY_CHARS = 20_000
// میانگین خواندن فارسی؛ اگر ایجنت عدد ندهد از همین تخمین استفاده می‌شود.
const WORDS_PER_MINUTE = 200

// کاور فقط نشانی http(s) بیرونی است؛ سرور خودش دانلود و ذخیره‌اش می‌کند.
const isImageUrl = (value) => /^https?:\/\/[^\s]+$/i.test(value)

function unprocessable(fields) {
  return new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}

// مقایسهٔ ثابت‌زمان روی hash تا طول کلید هم از زمان پاسخ لو نرود.
function keyMatches(provided, expected) {
  // کلید تنظیم‌نشده پیش از این تابع با ۵۰۳ رد می‌شود؛ اینجا همیشه مقدار دارد.
  const actual = createHash('sha256').update(String(provided ?? '')).digest()
  const wanted = createHash('sha256').update(String(expected)).digest()
  return timingSafeEqual(actual, wanted)
}

// فیلد اجباری: کلید نبودنش هم به خطای فارسی می‌رسد، نه پیام انگلیسی zod.
const textField = (max, min = 0) =>
  z
    .union([z.string(), z.null(), z.undefined()])
    .transform((value) => (typeof value === 'string' ? sanitizePlainText(value) : ''))
    .refine((value) => value.length >= min, `حداقل ${min} نویسه لازم است`)
    .refine((value) => value.length <= max, `حداکثر ${max} نویسه مجاز است`)

// فیلد اختیاری: undefined/null/رشتهٔ خالی همه به «خالی» تبدیل می‌شوند. علامت
// optional باید قبل از transform بیاید تا کلید غایب اصلاً اعتبارسنجی نشود.
const optionalTextField = (max, min = 0) => textField(max, min).optional()

const sourceUrlField = z
  .string()
  .nullish()
  .transform((value) => (value ? sanitizeHttpUrl(value) : ''))
  .refine(
    (value) => value === '' || (value.length <= 500 && /^https?:\/\//i.test(value)),
    'نشانی منبع باید با http:// یا https:// شروع شود',
  )
  .transform((value) => (value === '' ? null : value))

const coverImageUrlField = z
  .string()
  .nullish()
  .transform((value) => (value ? sanitizeHttpUrl(value) : ''))
  .refine(
    (value) => value === '' || (value.length <= 2048 && isImageUrl(value)),
    'نشانی تصویر باید با http:// یا https:// شروع شود',
  )
  .transform((value) => (value === '' ? null : value))

const publishedAtField = z
  .string()
  .nullish()
  .transform((value) => (value ? String(value).trim() : ''))
  .refine((value) => value === '' || !Number.isNaN(Date.parse(value)), 'تاریخ انتشار معتبر نیست')
  .transform((value) => (value === '' ? null : new Date(value).toISOString()))

const readingTimeField = z
  .union([z.number(), z.string(), z.null()])
  .optional()
  .transform((value) => (value === null || value === undefined || value === '' ? null : Number(value)))
  .refine(
    (value) => value === null || (Number.isInteger(value) && value >= 1 && value <= 120),
    'زمان مطالعه باید عددی بین ۱ تا ۱۲۰ دقیقه باشد',
  )

const ingestSchema = z.object({
  // شناسهٔ یکتای خبر نزد ابزار فرستنده؛ کلید ضدتکرار v2.
  externalId: z
    .string({ error: 'شناسهٔ خبر (externalId) را بفرستید' })
    .transform((value) => sanitizePlainText(value))
    .refine((value) => value.length >= 1, 'شناسهٔ خبر (externalId) را بفرستید')
    .refine((value) => value.length <= 200, 'حداکثر ۲۰۰ نویسه مجاز است'),
  title: textField(200, 5),
  categorySlug: z
    .string({ error: 'دسته خبر را انتخاب کنید' })
    .trim()
    .regex(SLUG_PATTERN, 'دسته خبر را انتخاب کنید'),
  sourceSlug: z
    .string()
    .nullish()
    .transform((value) => (value ? sanitizePlainText(String(value)).toLowerCase() : null)),
  sourceName: optionalTextField(120),
  sourceUrl: sourceUrlField,
  summary: textField(500, 1),
  body: textField(MAX_BODY_CHARS, 1),
  originalLanguage: z
    .string({ error: 'زبان اصلی خبر (originalLanguage) را بفرستید' })
    .trim()
    .toLowerCase()
    .regex(/^[a-z]{2}$/, 'زبان اصلی باید کد دوحرفی ISO 639-1 باشد (مثل sv)'),
  originalTitle: optionalTextField(300),
  originalPublishedAt: publishedAtField,
  readingTime: readingTimeField,
  coverImageUrl: coverImageUrlField,
  imageAlt: optionalTextField(200),
  imageCredit: optionalTextField(200),
})

/** کاور بدون متن جانشین، تصویری است که صفحه‌خوان نمی‌تواند توصیفش کند. */
function assertImageAlt({ coverImageUrl, imageAlt }) {
  if (!coverImageUrl) return
  if (imageAlt) return
  throw unprocessable({
    imageAlt: 'برای تصویر کاور، متن جانشین (alt) را بنویسید؛ صفحه‌خوان و موتور جست‌وجو همین را می‌خوانند',
  })
}

// تیتر فارسی اسلاگ لاتین نمی‌سازد؛ همان fallback پنل استفاده می‌شود تا نشانی
// همیشه معتبر بماند و ایجنت مجبور به تولید اسلاگ نباشد.
function slugify(value) {
  const ascii = String(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)

  return ascii || `news-${Date.now().toString(36)}`
}

async function uniqueSlug(base) {
  const root = String(base).slice(0, 110)
  let candidate = root
  let suffix = 2

  for (;;) {
    const { rows } = await query('SELECT 1 FROM news_articles WHERE slug = $1 LIMIT 1', [candidate])
    if (!rows.length) return candidate
    candidate = `${root}-${suffix++}`.slice(0, 120)
  }
}

async function categoryIdOf(slug) {
  const { rows } = await query('SELECT id FROM news_categories WHERE slug = $1 AND is_active', [slug])
  if (!rows[0]) throw unprocessable({ categorySlug: 'دسته انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

async function sourceIdOf(slug) {
  if (!slug) return null
  const { rows } = await query('SELECT id FROM news_sources WHERE slug = $1', [slug])
  if (!rows[0]) throw unprocessable({ sourceSlug: 'منبع انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

function estimateReadingMinutes(body) {
  const words = body.trim().split(/\s+/).filter(Boolean).length
  return Math.min(120, Math.max(1, Math.round(words / WORDS_PER_MINUTE)))
}

/** کلید ابزار → { clientId, name, autoPublish }؛ کلید env همان ابزار پشتیبان است (clientId=null). */
async function authenticate(request) {
  const provided = request.headers[INGEST_HEADER]
  const envKey = config.ingest.key

  if (typeof provided === 'string' && provided.length >= 16) {
    const hash = hashIngestKey(provided)
    const { rows } = await query(
      `UPDATE news_ingest_clients
          SET last_used_at = now()
        WHERE key_hash = $1 AND is_active
        RETURNING id, name, auto_publish`,
      [hash],
    )
    if (rows[0]) return { clientId: rows[0].id, name: rows[0].name, autoPublish: rows[0].auto_publish }
  }

  if (envKey && keyMatches(provided, envKey)) {
    return { clientId: null, name: 'env', autoPublish: config.ingest.envAutoPublish }
  }

  // هیچ کلیدی هرگز تعریف نشده: مسیر بسته است (نه «کلید غلط»)؛ کلید باطل‌شده ۴۰۱ است.
  if (!envKey) {
    const { rows } = await query('SELECT 1 FROM news_ingest_clients LIMIT 1')
    if (!rows.length) {
      throw new HttpError(503, 'دریافت خبر از ایجنت روی این سرور تنظیم نشده است', {
        code: 'ingest_disabled',
      })
    }
  }
  throw new HttpError(401, 'کلید دریافت خبر نامعتبر است', { code: 'unauthorized' })
}

/** کلید خام هرگز ذخیره نمی‌شود؛ فقط sha256 آن. */
export function hashIngestKey(key) {
  return createHash('sha256').update(String(key)).digest('hex')
}

function toIngestResult(row, created) {
  const result = {
    id: String(row.id),
    externalId: row.external_id,
    status: row.status,
    created,
  }
  if (row.status === 'published' && row.slug) result.url = `/news/${row.slug}`
  if (row.status === 'rejected' && row.review_note) result.rejectReason = row.review_note
  return result
}

const RESULT_COLUMNS = 'id, slug, status, external_id, review_note'

async function findExisting(runner, clientId, externalId) {
  const { rows } = await runner(
    `SELECT ${RESULT_COLUMNS} FROM news_articles
      WHERE ingest_client_id IS NOT DISTINCT FROM $1 AND external_id = $2
      LIMIT 1`,
    [clientId, externalId],
  )
  return rows[0] ?? null
}

export async function newsIngestRoutes(app) {
  // پاسخ به کلید ابزار وابسته است؛ هیچ لایهٔ کشی (پروکسی SSR، CDN) نگهش ندارد.
  app.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
  })

  app.post(
    '/news',
    {
      // متن ۲۰٬۰۰۰ نویسه‌ای فارسی روی سقف سراسری ۳۲KB جا نمی‌شود.
      bodyLimit: 96 * 1024,
      config: { rateLimit: config.ingest.rateLimit },
    },
    async (request, reply) => {
      const client = await authenticate(request)

      const data = parseBody(ingestSchema, request.body)
      const fields = {}
      if (!data.sourceUrl) fields.sourceUrl = 'نشانی خبر اصلی (sourceUrl) را بفرستید'
      if (!data.sourceName && !data.sourceSlug) fields.sourceName = 'نام منبع خبر (sourceName) را بفرستید'
      if (Object.keys(fields).length) throw unprocessable(fields)
      assertImageAlt(data)

      // مسیر سریع تکرار: retry ابزار پیش از دانلود تصویر همین‌جا جواب می‌گیرد.
      const existing = await findExisting(query, client.clientId, data.externalId)
      if (existing) return reply.code(200).send(toIngestResult(existing, false))

      const categoryId = await categoryIdOf(data.categorySlug)
      const sourceId = await sourceIdOf(data.sourceSlug)

      // کاور: دانلود، WebP، ذخیره در R2/S3 (یا دیسک). خطای تصویر خبر را رد نمی‌کند؛
      // خبر بدون کاور ذخیره می‌شود و هشدار برمی‌گردد تا مدیر کاور بگذارد.
      const warnings = {}
      let coverImageUrl = null
      if (data.coverImageUrl) {
        try {
          coverImageUrl = (await ingestCoverImage(data.coverImageUrl)).url
        } catch (error) {
          request.log.warn({ err: error, externalId: data.externalId }, 'ingest cover image failed')
          warnings.coverImageUrl =
            error instanceof CoverImageError ? error.message : 'پردازش تصویر ناموفق بود؛ خبر بدون کاور ذخیره شد'
        }
      }

      const status = client.autoPublish ? 'published' : 'pending'
      const publishedAt = status === 'published' ? new Date().toISOString() : null
      const body = data.body
      const readingTime = data.readingTime ?? estimateReadingMinutes(body)
      const slug = await uniqueSlug(slugify(data.title))

      // دو درخواست هم‌زمان با یک externalId: قفل مشورتی، سپس بررسی و درج در یک تراکنش.
      const db = await pool.connect()
      let created
      try {
        await db.query('BEGIN')
        await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `news-ingest:${client.clientId ?? 'env'}:${data.externalId}`,
        ])
        if (client.clientId) {
          const { rows: clientCheck } = await db.query(
            'SELECT is_active FROM news_ingest_clients WHERE id = $1 FOR SHARE',
            [client.clientId],
          )
          if (!clientCheck[0]?.is_active) {
            throw new HttpError(401, 'کلید دریافت خبر نامعتبر است', { code: 'unauthorized' })
          }
        }
        const again = await findExisting(db.query.bind(db), client.clientId, data.externalId)
        if (again) {
          await db.query('COMMIT')
          return reply.code(200).send(toIngestResult(again, false))
        }

        const { rows } = await db.query(
          `INSERT INTO news_articles
             (slug, category_id, source_id, source_url, title, summary, body,
              reading_time_minutes, status, published_at, cover_image_url, image_alt,
              ingest_client_id, external_id, source_name, original_language, original_title,
              original_published_at, image_credit)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
           RETURNING ${RESULT_COLUMNS}`,
          [
            slug,
            categoryId,
            sourceId,
            data.sourceUrl,
            data.title,
            data.summary,
            body,
            readingTime,
            status,
            publishedAt,
            coverImageUrl,
            coverImageUrl ? data.imageAlt : null,
            client.clientId,
            data.externalId,
            data.sourceName || null,
            data.originalLanguage,
            data.originalTitle || null,
            data.originalPublishedAt,
            coverImageUrl ? data.imageCredit || null : null,
          ],
        )
        created = rows[0]
        await db.query('COMMIT')
      } catch (error) {
        await db.query('ROLLBACK').catch(() => {})
        // برخورد هم‌زمان اسلاگ: به‌جای ۵۰۰، خطای قابل تکرار.
        if (error?.code === '23505') {
          throw new HttpError(409, 'خبر هم‌زمان در حال ثبت است؛ چند ثانیه بعد دوباره بفرستید', {
            code: 'conflict',
          })
        }
        throw error
      } finally {
        db.release()
      }

      await recordAudit({
        request,
        action: 'news.ingest',
        entityType: 'news',
        entityId: created.id,
        after: {
          slug: created.slug,
          title: data.title,
          status: created.status,
          externalId: data.externalId,
          client: client.name,
          sourceUrl: data.sourceUrl,
        },
      })

      const result = toIngestResult(created, true)
      if (Object.keys(warnings).length) result.warnings = warnings
      return reply.code(status === 'published' ? 201 : 202).send(result)
    },
  )

  // ابزار وضعیت خبر خودش را می‌پرسد (منتظر / منتشرشده / ردشده).
  app.get(
    '/news/:externalId',
    { config: { rateLimit: config.ingest.rateLimit } },
    async (request) => {
      const client = await authenticate(request)
      const externalId = sanitizePlainText(String(request.params.externalId))
      const row = externalId ? await findExisting(query, client.clientId, externalId) : null
      if (!row) throw new HttpError(404, 'خبری با این شناسه پیدا نشد', { code: 'not_found' })
      return toIngestResult(row, false)
    },
  )
}
