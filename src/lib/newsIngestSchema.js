import { createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { config } from '../config.js'
import { query } from '../db/pool.js'
import { HttpError } from './httpError.js'
import { SLUG_PATTERN } from './queryParams.js'
import { isSafeHttpUrl, sanitizeHttpUrl, sanitizePlainText } from './sanitize.js'

const INGEST_HEADER = 'x-ingest-key'
const MAX_BODY_CHARS = 20_000
const WORDS_PER_MINUTE = 200

export function unprocessableIngest(fields) {
  return new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}

function keyMatches(provided, expected) {
  const actual = createHash('sha256').update(String(provided ?? '')).digest()
  const wanted = createHash('sha256').update(String(expected)).digest()
  return timingSafeEqual(actual, wanted)
}

const textField = (max, min = 0) =>
  z
    .union([z.string(), z.null(), z.undefined()])
    .transform((value) => (typeof value === 'string' ? sanitizePlainText(value) : ''))
    .refine((value) => value.length >= min, `حداقل ${min} نویسه لازم است`)
    .refine((value) => value.length <= max, `حداکثر ${max} نویسه مجاز است`)

const optionalTextField = (max, min = 0) => textField(max, min).optional()

const sourceUrlField = z
  .string()
  .nullish()
  .transform((value) => (value ? sanitizeHttpUrl(value) : ''))
  .refine(
    (value) => value === '' || (value.length <= 500 && isSafeHttpUrl(value)),
    'نشانی منبع باید با http:// یا https:// شروع شود',
  )
  .transform((value) => (value === '' ? null : value))

const coverImageUrlField = z
  .string()
  .nullish()
  .transform((value) => (value ? sanitizeHttpUrl(value) : ''))
  .refine(
    (value) => value === '' || (value.length <= 2048 && isSafeHttpUrl(value)),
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
  .transform((value) =>
    value === null || value === undefined || value === '' ? null : Number(value),
  )
  .refine(
    (value) => value === null || (Number.isInteger(value) && value >= 1 && value <= 120),
    'زمان مطالعه باید عددی بین ۱ تا ۱۲۰ دقیقه باشد',
  )

export const ingestSchema = z.object({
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
    .transform((value) => (value ? sanitizePlainText(String(value)).toLowerCase() : null))
    .refine((value) => value === null || SLUG_PATTERN.test(value), 'شناسه منبع معتبر نیست'),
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

export function assertImageAlt({ coverImageUrl, imageAlt }) {
  if (!coverImageUrl || imageAlt) return
  throw unprocessableIngest({
    imageAlt:
      'برای تصویر کاور، متن جانشین (alt) را بنویسید؛ صفحه‌خوان و موتور جست‌وجو همین را می‌خوانند',
  })
}

export function slugifyIngestTitle(value) {
  const ascii = String(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)

  return ascii || `news-${Date.now().toString(36)}`
}

export async function uniqueIngestSlug(base) {
  const root = String(base).slice(0, 110)
  let candidate = root
  let suffix = 2

  for (;;) {
    const { rows } = await query('SELECT 1 FROM news_articles WHERE slug = $1 LIMIT 1', [candidate])
    if (!rows.length) return candidate
    candidate = `${root}-${suffix++}`.slice(0, 120)
  }
}

export async function categoryIdOf(slug) {
  const { rows } = await query('SELECT id FROM news_categories WHERE slug = $1 AND is_active', [
    slug,
  ])
  if (!rows[0]) throw unprocessableIngest({ categorySlug: 'دسته انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

export async function sourceIdOf(slug) {
  if (!slug) return null
  const { rows } = await query('SELECT id FROM news_sources WHERE slug = $1', [slug])
  if (!rows[0]) throw unprocessableIngest({ sourceSlug: 'منبع انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

export function estimateReadingMinutes(body) {
  const words = body.trim().split(/\s+/).filter(Boolean).length
  return Math.min(120, Math.max(1, Math.round(words / WORDS_PER_MINUTE)))
}

export function hashIngestKey(key) {
  return createHash('sha256').update(String(key)).digest('hex')
}

export async function authenticateIngestClient(request) {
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
    if (rows[0]) {
      return { clientId: rows[0].id, name: rows[0].name, autoPublish: rows[0].auto_publish }
    }
  }

  if (envKey && keyMatches(provided, envKey)) {
    return { clientId: null, name: 'env', autoPublish: config.ingest.envAutoPublish }
  }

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

export function toIngestResult(row, created) {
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
