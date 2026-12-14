import { createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { config } from '../config.js'
import { pool, query } from '../db/pool.js'
import { recordAudit } from '../lib/audit.js'
import { HttpError } from '../lib/httpError.js'
import { parseBody, SLUG_PATTERN } from '../lib/queryParams.js'
import { sanitizeHttpUrl, sanitizePlainText } from '../lib/sanitize.js'

// دریافت خبر از ایجنت خبرخوان/مترجم. ایجنت خبر منبع را می‌خواند، به فارسی
// ترجمه می‌کند و همین‌جا POST می‌کند؛ ردیف در news_articles ذخیره می‌شود و
// چون status='published' است، بلافاصله در ویو published_news و در نتیجه در
// /api/news و صفحه‌های سایت دیده می‌شود.
//
// چرا مسیر جدا از /api/admin/news: مسیر پنل به کوکی نشست، نقش مدیریتی و هدر
// ضد CSRF (و در تولید 2FA) وابسته است و برای ماشین شکننده است. اینجا فقط یک
// کلید ثابت در هدر X-Ingest-Key بررسی می‌شود و بدون کلید، مسیر با ۵۰۳ بسته
// است تا هرگز ناخواسته باز نشود.

const INGEST_HEADER = 'x-ingest-key'
const MAX_BODY_CHARS = 20_000
// میانگین خواندن فارسی؛ اگر ایجنت عدد ندهد از همین تخمین استفاده می‌شود.
const WORDS_PER_MINUTE = 200

// همان قاعدهٔ کاور پنل: یا فایل آپلودشدهٔ خودمان یا نشانی http(s).
const UPLOADED_IMAGE_PATH =
  /^\/api\/media\/news\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|jpeg|webp)$/i
const isImageUrl = (value) => /^https?:\/\/[^\s]+$/i.test(value) || UPLOADED_IMAGE_PATH.test(value)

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

const slugField = z
  .string()
  .nullish()
  .transform((value) => (value ? sanitizePlainText(String(value)).toLowerCase() : null))
  .refine(
    (value) => value === null || (value.length <= 120 && SLUG_PATTERN.test(value)),
    'شناسه فقط با حروف لاتین کوچک، عدد و خط تیره مجاز است',
  )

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
    'نشانی تصویر باید با http:// یا https:// شروع شود یا فایل آپلودشده باشد',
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
  title: textField(200, 5),
  slug: slugField,
  categorySlug: z
    .string({ error: 'دسته خبر را انتخاب کنید' })
    .trim()
    .regex(SLUG_PATTERN, 'دسته خبر را انتخاب کنید'),
  sourceSlug: z
    .string()
    .nullish()
    .transform((value) => (value ? sanitizePlainText(String(value)).toLowerCase() : null)),
  sourceUrl: sourceUrlField,
  summary: optionalTextField(500),
  body: optionalTextField(MAX_BODY_CHARS),
  readingTime: readingTimeField,
  coverImageUrl: coverImageUrlField,
  imageAlt: optionalTextField(200),
  status: z.enum(['draft', 'published']).default('published'),
  publishedAt: publishedAtField,
})

/** انتشار بدون خلاصه/متن یعنی کارت و صفحهٔ خالی؛ همان‌جا رد می‌شود. */
function assertPublishable({ status, summary, body }) {
  if (status !== 'published') return
  const fields = {}
  if (!summary) fields.summary = 'برای انتشار، خلاصه خبر را وارد کنید'
  if (!body) fields.body = 'برای انتشار، متن خبر را وارد کنید'
  if (Object.keys(fields).length) throw unprocessable(fields)
}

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

export async function newsIngestRoutes(app) {
  app.post(
    '/news',
    {
      // متن ۲۰٬۰۰۰ نویسه‌ای فارسی روی سقف سراسری ۳۲KB جا نمی‌شود.
      bodyLimit: 96 * 1024,
      config: { rateLimit: config.ingest.rateLimit },
    },
    async (request, reply) => {
      if (!config.ingest.key) {
        throw new HttpError(503, 'دریافت خبر از ایجنت روی این سرور تنظیم نشده است', {
          code: 'ingest_disabled',
        })
      }
      if (!keyMatches(request.headers[INGEST_HEADER], config.ingest.key)) {
        throw new HttpError(401, 'کلید دریافت خبر نامعتبر است', { code: 'unauthorized' })
      }

      const data = parseBody(ingestSchema, request.body)
      const body = data.body ?? ''
      assertPublishable({ ...data, body })
      assertImageAlt(data)

      // مسیر سریع تکرار: پیش از تولید/بررسی اسلاگ، همان نشانی را می‌بینیم تا
      // retry ایجنت با همان slug به خطای «نشانی تکراری» نخورد.
      if (data.sourceUrl) {
        const { rows } = await query(
          'SELECT id, slug, status FROM news_articles WHERE source_url = $1 LIMIT 1',
          [data.sourceUrl],
        )
        if (rows[0]) return reply.code(200).send({ ...rows[0], created: false })
      }

      const categoryId = await categoryIdOf(data.categorySlug)
      const sourceId = await sourceIdOf(data.sourceSlug)

      let slug
      if (data.slug) {
        const { rows } = await query('SELECT 1 FROM news_articles WHERE slug = $1 LIMIT 1', [data.slug])
        if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای خبر دیگری ثبت شده است' })
        slug = data.slug
      } else {
        slug = await uniqueSlug(slugify(data.title))
      }

      // خبر منتشرشده بدون تاریخ در ویو عمومی دیده نمی‌شود؛ تاریخ همین لحظه.
      const publishedAt =
        data.status === 'published'
          ? (data.publishedAt ?? new Date().toISOString())
          : (data.publishedAt ?? null)
      const readingTime = data.readingTime ?? estimateReadingMinutes(body)

      // ارسال دوبارهٔ همان خبر (retry ایجنت، اجرای دوبارهٔ زمان‌بندی) نباید ردیف
      // تکراری بسازد. source_url کلید طبیعی است ولی ایندکس یکتا ندارد، چون پنل
      // عمداً می‌تواند دو خبر با یک نشانی منبع بسازد؛ پس بررسی و درج در یک
      // تراکنش با قفل مشورتی روی همان نشانی انجام می‌شود (دو درخواست هم‌زمان
      // یکی پس از دیگری بررسی می‌شوند، نه هر دو با هم).
      const client = await pool.connect()
      let created
      try {
        await client.query('BEGIN')
        if (data.sourceUrl) {
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
            `news-ingest:${data.sourceUrl}`,
          ])
          const { rows: existing } = await client.query(
            'SELECT id, slug, status FROM news_articles WHERE source_url = $1 LIMIT 1',
            [data.sourceUrl],
          )
          if (existing[0]) {
            await client.query('COMMIT')
            return reply.code(200).send({ ...existing[0], created: false })
          }
        }

        const { rows } = await client.query(
          `INSERT INTO news_articles
             (slug, category_id, source_id, source_url, title, summary, body,
              reading_time_minutes, status, published_at, cover_image_url, image_alt)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING id, slug, status`,
          [
            slug,
            categoryId,
            sourceId,
            data.sourceUrl,
            data.title,
            data.summary || null,
            body,
            readingTime,
            data.status,
            publishedAt,
            data.coverImageUrl,
            data.imageAlt || null,
          ],
        )
        created = rows[0]
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        // دو درخواست هم‌زمان با یک اسلاگ: به‌جای ۵۰۰، خطای فیلد برگردان.
        if (error?.code === '23505') {
          throw unprocessable({ slug: 'این نشانی همین حالا برای خبر دیگری ثبت شد؛ دوباره تلاش کنید' })
        }
        throw error
      } finally {
        client.release()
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
          sourceUrl: data.sourceUrl,
        },
      })

      return reply.code(201).send({ ...created, created: true })
    },
  )
}
