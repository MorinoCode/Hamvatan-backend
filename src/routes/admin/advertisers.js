import { z } from 'zod'
import { query } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { recordAudit } from '../../lib/audit.js'
import { parseBody, parseQuery, pickString } from '../../lib/queryParams.js'
import { countTotal, listResponse, TOTAL_COLUMN } from '../../lib/paginatedList.js'
import { normalizeEmail } from '../../lib/sanitize.js'
import { toAdminAdvertiser } from '../../lib/serialize.js'
import { nullableUrl, parseId, text } from './shared.js'

const advertiserSchema = z.object({
  name: text(120).refine((value) => value.length >= 2, 'نام آگهی‌دهنده باید حداقل ۲ نویسه باشد'),
  contactEmail: z
    .union([z.string(), z.null()])
    .transform((value) => (value ? normalizeEmail(value) : null))
    .refine(
      (value) =>
        value === null || (value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)),
      'ایمیل معتبر نیست',
    ),
  websiteUrl: nullableUrl,
})

const advertiserPatchSchema = advertiserSchema.partial()

const advertiserQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

export function registerAdminAdvertiserRoutes(app) {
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
    return reply
      .code(201)
      .send(toAdminAdvertiser({ ...rows[0], campaign_count: 0, creative_count: 0 }))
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
}
