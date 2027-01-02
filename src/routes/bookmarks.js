import { z } from 'zod'
import { query } from '../db/pool.js'
import { requireAuth } from '../lib/authGuard.js'
import { HttpError } from '../lib/httpError.js'
import { parseBody } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'

const TARGET_TYPES = ['news', 'job', 'classified', 'business']

const bookmarkSchema = z.object({
  targetType: z.enum(TARGET_TYPES, { error: 'نوع محتوا معتبر نیست' }),
  targetId: z
    .union([z.string(), z.number()])
    .transform((value) => String(value).trim())
    .refine((value) => /^\d{1,18}$/.test(value) && BigInt(value) > 0n, 'شناسه محتوا معتبر نیست'),
})

const TARGET_TABLES = {
  news: { view: 'published_news', titleCol: 'title', pathPrefix: '/news' },
  job: { view: 'active_job_ads', titleCol: 'title', pathPrefix: '/jobs' },
  classified: { view: 'active_classified_ads', titleCol: 'title', pathPrefix: '/classifieds' },
  business: { view: 'published_businesses', titleCol: 'name', pathPrefix: '/businesses' },
}

async function assertTargetExists(targetType, targetId) {
  const cfg = TARGET_TABLES[targetType]
  const { rows } = await query(`SELECT id FROM ${cfg.view} WHERE id = $1::bigint LIMIT 1`, [targetId])
  if (!rows[0]) {
    throw new HttpError(404, 'این مورد برای ذخیره‌سازی پیدا نشد', { code: 'not_found' })
  }
}

/**
 * مسیرهای نشان‌کردن / ذخیره‌سازی محتوا برای کاربران واردشده (`/api/bookmarks`).
 */
export async function bookmarksRoutes(app) {
  app.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'private, no-store')
  })

  app.get('/', { preHandler: requireAuth() }, async (request) => {
    const userId = request.authUser.id
    const { rows } = await query(
      `SELECT b.id, b.target_type, b.target_id, b.created_at,
              CASE b.target_type
                WHEN 'news' THEN n.title
                WHEN 'job' THEN j.title
                WHEN 'classified' THEN c.title
                WHEN 'business' THEN co.name
              END AS title,
              CASE b.target_type
                WHEN 'news' THEN n.slug
                WHEN 'job' THEN j.slug
                WHEN 'classified' THEN c.slug
                WHEN 'business' THEN co.slug
              END AS slug,
              CASE b.target_type
                WHEN 'news' THEN n.category_slug
                WHEN 'job' THEN jc.slug
                WHEN 'classified' THEN c.category_slug
                WHEN 'business' THEN co.category_slug
              END AS category_slug
         FROM user_bookmarks b
         LEFT JOIN published_news n ON b.target_type = 'news' AND n.id = b.target_id
         LEFT JOIN active_job_ads j ON b.target_type = 'job' AND j.id = b.target_id
         LEFT JOIN job_categories jc ON jc.id = j.category_id
         LEFT JOIN active_classified_ads c ON b.target_type = 'classified' AND c.id = b.target_id
         LEFT JOIN published_businesses co ON b.target_type = 'business' AND co.id = b.target_id
        WHERE b.user_id = $1
        ORDER BY b.created_at DESC, b.id DESC
        LIMIT 200`,
      [userId],
    )

    return {
      items: rows
        .filter((row) => Boolean(row.slug && row.title))
        .map((row) => ({
          id: String(row.id),
          targetType: row.target_type,
          targetId: String(row.target_id),
          slug: row.slug,
          title: row.title,
          categorySlug: row.category_slug ?? null,
          url: `${TARGET_TABLES[row.target_type].pathPrefix}/${encodeURIComponent(row.slug)}`,
          createdAt: new Date(row.created_at).toISOString(),
        })),
    }
  })

  app.post(
    '/',
    {
      preHandler: requireAuth(),
      config: { rateLimit: { max: 60, timeWindow: '5 minutes', keyGenerator: ipRateLimitKey } },
    },
    async (request, reply) => {
      const { targetType, targetId } = parseBody(bookmarkSchema, request.body)
      await assertTargetExists(targetType, targetId)

      const { rows } = await query(
        `INSERT INTO user_bookmarks (user_id, target_type, target_id)
         VALUES ($1, $2, $3::bigint)
         ON CONFLICT (user_id, target_type, target_id)
         DO UPDATE SET user_id = EXCLUDED.user_id
         RETURNING id, target_type, target_id, created_at`,
        [request.authUser.id, targetType, targetId],
      )

      const row = rows[0]
      return reply.code(201).send({
        id: String(row.id),
        targetType: row.target_type,
        targetId: String(row.target_id),
        createdAt: new Date(row.created_at).toISOString(),
      })
    },
  )

  app.delete('/:targetType/:targetId', { preHandler: requireAuth() }, async (request) => {
    const parsed = bookmarkSchema.safeParse({
      targetType: request.params.targetType,
      targetId: request.params.targetId,
    })
    if (!parsed.success) {
      throw new HttpError(404, 'مورد ذخیره‌شده پیدا نشد', { code: 'not_found' })
    }

    const { rowCount } = await query(
      `DELETE FROM user_bookmarks
        WHERE user_id = $1 AND target_type = $2 AND target_id = $3::bigint`,
      [request.authUser.id, parsed.data.targetType, parsed.data.targetId],
    )
    return { ok: true, removed: rowCount > 0 }
  })
}
