import { config } from '../config.js'
import { pool, query } from '../db/pool.js'
import { recordAudit } from '../lib/audit.js'
import { HttpError } from '../lib/httpError.js'
import { CoverImageError, cleanupIngestedCoverImage, ingestCoverImage } from '../lib/ingestImage.js'
import {
  assertImageAlt,
  authenticateIngestClient,
  categoryIdOf,
  estimateReadingMinutes,
  hashIngestKey,
  ingestSchema,
  slugifyIngestTitle,
  sourceIdOf,
  toIngestResult,
  uniqueIngestSlug,
  unprocessableIngest,
} from '../lib/newsIngestSchema.js'
import { enqueuePushEvent } from '../lib/pushEvents.js'
import { parseBody } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import { sanitizePlainText } from '../lib/sanitize.js'

export { hashIngestKey }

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
  app.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
  })

  app.post(
    '/news',
    {
      bodyLimit: 96 * 1024,
      config: { rateLimit: { ...config.ingest.rateLimit, keyGenerator: ipRateLimitKey } },
    },
    async (request, reply) => {
      const client = await authenticateIngestClient(request)

      const data = parseBody(ingestSchema, request.body)
      const fields = {}
      if (!data.sourceUrl) fields.sourceUrl = 'نشانی خبر اصلی (sourceUrl) را بفرستید'
      if (!data.sourceName && !data.sourceSlug) {
        fields.sourceName = 'نام منبع خبر (sourceName) را بفرستید'
      }
      if (Object.keys(fields).length) throw unprocessableIngest(fields)
      assertImageAlt(data)

      const existing = await findExisting(query, client.clientId, data.externalId)
      if (existing) return reply.code(200).send(toIngestResult(existing, false))

      const categoryId = await categoryIdOf(data.categorySlug)
      const sourceId = await sourceIdOf(data.sourceSlug)

      const warnings = {}
      let ingestedCover = null
      let coverImageUrl = null
      if (data.coverImageUrl) {
        try {
          ingestedCover = await ingestCoverImage(data.coverImageUrl)
          coverImageUrl = ingestedCover.url
        } catch (error) {
          request.log.warn({ err: error, externalId: data.externalId }, 'ingest cover image failed')
          warnings.coverImageUrl =
            error instanceof CoverImageError
              ? error.message
              : 'پردازش تصویر ناموفق بود؛ خبر بدون کاور ذخیره شد'
        }
      }

      const status = client.autoPublish ? 'published' : 'pending'
      const publishedAt = status === 'published' ? new Date().toISOString() : null
      const body = data.body
      const readingTime = data.readingTime ?? estimateReadingMinutes(body)
      const slug = await uniqueIngestSlug(slugifyIngestTitle(data.title))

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
          await cleanupIngestedCoverImage(ingestedCover)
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
        await cleanupIngestedCoverImage(ingestedCover)
        if (error?.code === '23505') {
          throw new HttpError(409, 'خبر هم‌زمان در حال ثبت است؛ چند ثانیه بعد دوباره بفرستید', {
            code: 'conflict',
          })
        }
        throw error
      } finally {
        db.release()
      }

      if (created.status === 'published') {
        try {
          await enqueuePushEvent(
            { query },
            {
              entityType: 'news',
              entityId: created.id,
              triggerKind: 'publish',
              channel: 'news',
              categorySlug: data.categorySlug,
              pushScope: 'category',
              title: data.title,
              body: data.summary || data.title,
              targetUrl: `/news/${created.slug}`,
              imageUrl: coverImageUrl,
              createdByAdminId: null,
            },
          )
        } catch (err) {
          request.log.warn({ err, newsId: String(created.id) }, 'push enqueue failed after autoPublish')
        }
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

  app.get(
    '/news/:externalId',
    { config: { rateLimit: { ...config.ingest.rateLimit, keyGenerator: ipRateLimitKey } } },
    async (request) => {
      const client = await authenticateIngestClient(request)
      const externalId = sanitizePlainText(String(request.params.externalId)).slice(0, 200)
      const row = externalId ? await findExisting(query, client.clientId, externalId) : null
      if (!row) throw new HttpError(404, 'خبری با این شناسه پیدا نشد', { code: 'not_found' })
      return toIngestResult(row, false)
    },
  )
}
