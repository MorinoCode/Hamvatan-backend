import { z } from 'zod'
import { query, withTransaction } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { parseQuery, pickString, SLUG_PATTERN } from '../../lib/queryParams.js'
import { toAdminAd } from '../../lib/serialize.js'
import {
  AD_SELECT,
  AD_STATES,
  AD_STATE_SQL,
  ID_PATTERN,
  placementAvailability,
  unprocessable,
} from './shared.js'
import { registerAdminAdMutationRoutes } from './adMutations.js'
import { registerAdminPlacementRoutes } from './placements.js'

const adsQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  placement: z.string().regex(SLUG_PATTERN, 'شناسه جایگاه معتبر نیست').optional(),
  state: z.enum(AD_STATES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

export function registerAdminAdsRoutes(app) {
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
        `(cr.title ILIKE $${params.length} ESCAPE '\\' OR cr.sponsor ILIKE $${params.length} ESCAPE '\\' OR cp.name ILIKE $${params.length} ESCAPE '\\' OR a.name ILIKE $${params.length} ESCAPE '\\')`,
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

    const where = `WHERE ${conditions.join(' AND ')}`

    const { rows: countRows } = await query(
      `SELECT count(*)::int AS total
         FROM ad_creatives cr
         JOIN ad_campaigns cp ON cp.id = cr.campaign_id
         JOIN advertisers a ON a.id = cp.advertiser_id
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

  app.get('/ads/availability', async (request) => {
    const campaignId = pickString(request.query.campaignId)
    const rawStartsAt = pickString(request.query.startsAt)
    const rawEndsAt = pickString(request.query.endsAt)
    const rawExcludeAdId = pickString(request.query.excludeAdId)

    let resolvedCampaignId = null
    let startsAt
    let endsAt
    let excludeAdId = null

    if (rawExcludeAdId) {
      if (!ID_PATTERN.test(rawExcludeAdId)) {
        throw unprocessable({ excludeAdId: 'شناسه تبلیغ معتبر نیست' })
      }
      excludeAdId = rawExcludeAdId
    }

    if (rawStartsAt || rawEndsAt) {
      const parsedStart =
        rawStartsAt && !Number.isNaN(Date.parse(rawStartsAt))
          ? new Date(rawStartsAt).toISOString()
          : null
      const parsedEnd =
        rawEndsAt && !Number.isNaN(Date.parse(rawEndsAt))
          ? new Date(rawEndsAt).toISOString()
          : null
      if (!parsedStart) throw unprocessable({ startsAt: 'تاریخ شروع معتبر نیست' })
      if (!parsedEnd || new Date(parsedEnd) <= new Date(parsedStart)) {
        throw unprocessable({ endsAt: 'تاریخ پایان باید بعد از تاریخ شروع باشد' })
      }
      startsAt = parsedStart
      endsAt = parsedEnd
    } else {
      if (!campaignId || !ID_PATTERN.test(campaignId)) {
        throw unprocessable({ campaignId: 'کمپین معتبر نیست' })
      }
      const { rows } = await query(
        'SELECT id, name, starts_at, ends_at FROM ad_campaigns WHERE id = $1',
        [campaignId],
      )
      const campaign = rows[0]
      if (!campaign) throw new HttpError(404, 'این کمپین پیدا نشد', { code: 'not_found' })
      resolvedCampaignId = String(campaign.id)
      startsAt = campaign.starts_at
      endsAt = campaign.ends_at
    }

    const { rows: placements } = await query(
      'SELECT id, code, label_fa, max_items, allowed_types FROM ad_placements ORDER BY id',
    )
    const availability = await withTransaction((client) =>
      placementAvailability(client, placements, startsAt, endsAt, excludeAdId),
    )

    return {
      campaignId: resolvedCampaignId,
      startsAt,
      endsAt,
      placements: availability.map((placement) => ({
        code: placement.code,
        label: placement.label_fa,
        maxItems: placement.maxItems,
        booked: placement.booked,
        full: placement.full,
      })),
    }
  })

  registerAdminAdMutationRoutes(app)
  registerAdminPlacementRoutes(app)
}
