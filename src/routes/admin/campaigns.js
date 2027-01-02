import { z } from 'zod'
import { query } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { recordAudit } from '../../lib/audit.js'
import { parseBody, parseQuery, pickString } from '../../lib/queryParams.js'
import { countTotal, listResponse, TOTAL_COLUMN } from '../../lib/paginatedList.js'
import { toAdminCampaign } from '../../lib/serialize.js'
import {
  CAMPAIGN_STATUSES,
  ID_PATTERN,
  isoDate,
  parseId,
  text,
  unprocessable,
  versionField,
} from './shared.js'
import { registerAdminAdvertiserRoutes } from './advertisers.js'
import { registerAdminCampaignActionRoutes } from './campaignActions.js'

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

const campaignsQuerySchema = z.object({
  advertiserId: z.string().regex(ID_PATTERN, 'آگهی‌دهنده معتبر نیست').optional(),
  status: z.enum(CAMPAIGN_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

const expiringQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(60).default(7),
})

export function registerAdminCampaignRoutes(app) {
  registerAdminAdvertiserRoutes(app)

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
              cp.starts_at, cp.ends_at, cp.budget_total, cp.version, cp.created_at, cp.updated_at,
              (SELECT count(*)::int FROM ad_creatives cr WHERE cr.campaign_id = cp.id AND cr.deleted_at IS NULL) AS creative_count,
              (SELECT count(*)::int FROM ad_creatives cr WHERE cr.campaign_id = cp.id AND cr.is_active AND cr.deleted_at IS NULL) AS active_creative_count,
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

  app.get('/campaigns/expiring', async (request) => {
    const { days } = parseQuery(expiringQuerySchema, {
      days: pickString(request.query.days) ?? 7,
    })
    const { rows } = await query(
      `SELECT cp.id, cp.advertiser_id, a.name AS advertiser_name, cp.name, cp.status,
              cp.starts_at, cp.ends_at, cp.budget_total, cp.version, cp.created_at, cp.updated_at,
              (SELECT count(*)::int FROM ad_creatives cr WHERE cr.campaign_id = cp.id AND cr.deleted_at IS NULL) AS creative_count,
              (SELECT count(*)::int FROM ad_creatives cr
                WHERE cr.campaign_id = cp.id AND cr.is_active AND cr.deleted_at IS NULL) AS active_creative_count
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
       RETURNING id, advertiser_id, name, status, starts_at, ends_at, budget_total, version, created_at, updated_at`,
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

    const { rows: detailedRows } = await query(
      `SELECT cp.*, a.name AS advertiser_name,
              (SELECT count(*)::int FROM ad_creatives cr WHERE cr.campaign_id = cp.id AND cr.deleted_at IS NULL) AS creative_count,
              (SELECT count(*)::int FROM ad_creatives cr WHERE cr.campaign_id = cp.id AND cr.is_active AND cr.deleted_at IS NULL) AS active_creative_count
         FROM ad_campaigns cp JOIN advertisers a ON a.id = cp.advertiser_id WHERE cp.id = $1`,
      [id],
    )

    return toAdminCampaign(detailedRows[0])
  })

  registerAdminCampaignActionRoutes(app)
}
