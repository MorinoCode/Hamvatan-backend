import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { query, withTransaction } from '../db/pool.js'
import { recordAudit } from '../lib/audit.js'
import { requireStepUp } from '../lib/authGuard.js'
import { HttpError } from '../lib/httpError.js'
import { parseBody } from '../lib/queryParams.js'
import { enqueuePushEvent } from '../lib/pushEvents.js'
import { sanitizePlainText } from '../lib/sanitize.js'
import { hashIngestKey } from './newsIngest.js'

// صف بازبینی خبرهای ابزار خودکار + مدیریت کلید ابزارها. زیر /api/admin ثبت
// می‌شود و همان گاردهای پنل (نشست، CSRF، نقش) را دارد؛ چون در allowlist ناظر
// نیست، فقط admin دسترسی دارد.

const ID_PATTERN = /^[1-9]\d{0,18}$/

function parseId(value) {
  const id = String(value)
  if (!ID_PATTERN.test(id)) throw new HttpError(404, 'موردی با این شناسه پیدا نشد', { code: 'not_found' })
  return id
}

function unprocessable(fields) {
  return new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}

const rejectSchema = z.object({
  reason: z
    .string({ error: 'دلیل رد را بنویسید' })
    .transform((value) => sanitizePlainText(value))
    .refine((value) => value.length >= 3, 'دلیل رد را بنویسید (حداقل ۳ نویسه)')
    .refine((value) => value.length <= 500, 'حداکثر ۵۰۰ نویسه مجاز است'),
})

const approveNewsSchema = z
  .object({
    sendPush: z.boolean().default(false),
    pushScope: z.enum(['category', 'urgent']).default('category'),
  })
  .default({ sendPush: false, pushScope: 'category' })

const clientName = z
  .string({ error: 'نام ابزار را بنویسید' })
  .transform((value) => sanitizePlainText(value))
  .refine((value) => value.length >= 2, 'نام ابزار باید حداقل ۲ نویسه باشد')
  .refine((value) => value.length <= 80, 'حداکثر ۸۰ نویسه مجاز است')

const clientCreateSchema = z.object({
  name: clientName,
  autoPublish: z.boolean().default(false),
})

const clientPatchSchema = z.object({
  name: clientName.optional(),
  isActive: z.boolean().optional(),
  autoPublish: z.boolean().optional(),
})

function toIngestClient(row) {
  return {
    id: String(row.id),
    name: row.name,
    keyPrefix: row.key_prefix,
    isActive: row.is_active,
    autoPublish: row.auto_publish,
    createdAt: new Date(row.created_at).toISOString(),
    lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null,
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    pendingCount: row.pending_count,
    totalCount: row.total_count,
  }
}

const CLIENT_SELECT = `
  SELECT c.*,
         (SELECT count(*) FROM news_articles a WHERE a.ingest_client_id = c.id AND a.status = 'pending')::int AS pending_count,
         (SELECT count(*) FROM news_articles a WHERE a.ingest_client_id = c.id)::int AS total_count
    FROM news_ingest_clients c
`

/** کلید تازه: پیشوند خوانا + ۳۲ بایت تصادفی (base64url). */
export function generateIngestKey() {
  return `hvi_${randomBytes(32).toString('base64url')}`
}

export async function newsReviewRoutes(app, { loadNews, loadNewsRow, assertNewsPublishable, assertNewsImageAlt }) {
  // --- صف بازبینی ----------------------------------------------------------

  app.post('/news/:id/approve', async (request) => {
    const id = parseId(request.params.id)
    const { sendPush, pushScope } = parseBody(approveNewsSchema, request.body ?? {})
    const current = await loadNewsRow(id)
    if (current.status !== 'pending' && current.status !== 'rejected') {
      throw new HttpError(409, 'فقط خبر در انتظار بازبینی یا ردشده را می‌شود تأیید کرد', {
        code: 'invalid_status',
      })
    }
    assertNewsPublishable({ status: 'published', body: current.body, summary: current.summary })
    assertNewsImageAlt({ coverImageUrl: current.cover_image_url, imageAlt: current.image_alt })

    // شرط وضعیت در خود UPDATE: دو کلیک هم‌زمان دو بار ثبت نمی‌شود.
    const { rowCount } = await query(
      `UPDATE news_articles
          SET status = 'published',
              published_at = now(),
              review_note = NULL,
              reviewed_at = now()
        WHERE id = $1 AND status IN ('pending', 'rejected')`,
      [id],
    )
    if (!rowCount) {
      throw new HttpError(409, 'وضعیت این خبر همین حالا تغییر کرد؛ صفحه را تازه کنید', { code: 'invalid_status' })
    }

    const approved = await loadNews(id)

    await recordAudit({
      request,
      action: 'news.approve',
      entityType: 'news',
      entityId: id,
      before: { status: current.status },
      after: { status: 'published', sendPush },
    })

    if (sendPush) {
      try {
        await enqueuePushEvent({ query }, {
          entityType: 'news',
          entityId: id,
          triggerKind: 'approve',
          channel: 'news',
          categorySlug: approved.categorySlug,
          pushScope,
          title: approved.title,
          body: approved.summary || approved.title,
          targetUrl: `/news/${approved.slug}`,
          imageUrl: approved.coverImageUrl,
          createdByAdminId: request.authUser?.id ?? null,
        })
      } catch (err) {
        request.log?.warn?.({ err, entityType: 'news', entityId: id }, 'push_enqueue_failed')
      }
    }

    return approved
  })

  app.post('/news/:id/reject', async (request) => {
    const id = parseId(request.params.id)
    const { reason } = parseBody(rejectSchema, request.body ?? {})
    const current = await loadNewsRow(id)
    if (current.status !== 'pending') {
      throw new HttpError(409, 'فقط خبر در انتظار بازبینی را می‌شود رد کرد', { code: 'invalid_status' })
    }

    const { rowCount } = await query(
      `UPDATE news_articles
          SET status = 'rejected', review_note = $2, reviewed_at = now()
        WHERE id = $1 AND status = 'pending'`,
      [id, reason],
    )
    if (!rowCount) {
      throw new HttpError(409, 'وضعیت این خبر همین حالا تغییر کرد؛ صفحه را تازه کنید', { code: 'invalid_status' })
    }

    await recordAudit({
      request,
      action: 'news.reject',
      entityType: 'news',
      entityId: id,
      before: { status: current.status },
      after: { status: 'rejected', reason },
    })
    return loadNews(id)
  })

  // --- کلید ابزارهای دریافت خبر --------------------------------------------

  app.get('/ingest-clients', async () => {
    const { rows } = await query(`${CLIENT_SELECT} ORDER BY c.is_active DESC, c.created_at DESC`)
    return { items: rows.map(toIngestClient) }
  })

  // ساخت کلید یعنی دادن اجازهٔ ارسال خبر؛ مثل تغییر نقش، تأیید دوبارهٔ هویت می‌خواهد.
  app.post('/ingest-clients', { preHandler: requireStepUp() }, async (request, reply) => {
    const data = parseBody(clientCreateSchema, request.body ?? {})
    const key = generateIngestKey()

    const { rows } = await query(
      `INSERT INTO news_ingest_clients (name, key_hash, key_prefix, auto_publish)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [data.name, hashIngestKey(key), key.slice(0, 10), data.autoPublish],
    )
    const id = rows[0].id

    await recordAudit({
      request,
      action: 'ingest_client.create',
      entityType: 'ingest_client',
      entityId: id,
      after: { name: data.name, autoPublish: data.autoPublish },
    })

    const { rows: created } = await query(`${CLIENT_SELECT} WHERE c.id = $1`, [id])
    // کلید خام فقط همین یک بار برمی‌گردد؛ سرور فقط hash آن را نگه می‌دارد.
    return reply.code(201).send({ client: toIngestClient(created[0]), key })
  })

  app.patch('/ingest-clients/:id', { preHandler: requireStepUp() }, async (request) => {
    const id = parseId(request.params.id)
    const patch = parseBody(clientPatchSchema, request.body ?? {})

    const updated = await withTransaction(async (client) => {
      const { rows: currentRows } = await client.query(
        'SELECT * FROM news_ingest_clients WHERE id = $1 FOR UPDATE',
        [id],
      )
      const current = currentRows[0]
      if (!current) throw new HttpError(404, 'این ابزار پیدا نشد', { code: 'not_found' })

      // کلید باطل‌شده دوباره فعال نمی‌شود؛ کلید تازه بسازید تا کلید لورفته برنگردد.
      if (patch.isActive === true && !current.is_active) {
        throw unprocessable({ isActive: 'کلید باطل‌شده دوباره فعال نمی‌شود؛ یک کلید تازه بسازید' })
      }

      const next = {
        name: patch.name ?? current.name,
        isActive: patch.isActive ?? current.is_active,
        autoPublish: patch.autoPublish ?? current.auto_publish,
      }

      await client.query(
        `UPDATE news_ingest_clients
            SET name = $2,
                is_active = $3,
                auto_publish = $4,
                revoked_at = CASE WHEN $3 THEN revoked_at ELSE coalesce(revoked_at, now()) END,
                updated_at = now()
          WHERE id = $1`,
        [id, next.name, next.isActive, next.autoPublish],
      )

      await recordAudit({
        client,
        request,
        action: next.isActive ? 'ingest_client.update' : 'ingest_client.revoke',
        entityType: 'ingest_client',
        entityId: id,
        before: { name: current.name, isActive: current.is_active, autoPublish: current.auto_publish },
        after: next,
      })

      const { rows } = await client.query(`${CLIENT_SELECT} WHERE c.id = $1`, [id])
      return toIngestClient(rows[0])
    })

    return updated
  })
}
