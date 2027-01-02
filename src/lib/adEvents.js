import { createHmac } from 'node:crypto'
import { z } from 'zod'
import { config } from '../config.js'
import { query } from '../db/pool.js'
import { HttpError } from './httpError.js'
import { recordAdEventSuppressed } from './metrics.js'
import { isOriginAllowed } from './origin.js'
import { parseBody, SLUG_PATTERN } from './queryParams.js'
import { normalizeAddressForRateLimit } from './rateLimitKey.js'
import { sanitizePlainText } from './sanitize.js'
import { maskRequestUrl } from './secrets.js'

const adEventSchema = z.object({
  adId: z
    .any()
    .transform((value) => String(value ?? '').trim())
    .refine((value) => /^\d{1,18}$/.test(value) && BigInt(value) > 0n, 'شناسه آگهی معتبر نیست'),
  placement: z.string().regex(SLUG_PATTERN, 'جایگاه تبلیغ معتبر نیست').optional(),
})

const EVENT_TABLES = { impression: 'ad_impressions', click: 'ad_clicks' }
const PARTITION_ERROR_CODES = new Set(['23514', '42P01'])

function requestPath(request) {
  const referer = request.headers.referer
  if (typeof referer !== 'string') return null

  try {
    const url = new URL(referer)
    if (!isOriginAllowed(url.origin)) return null
    return sanitizePlainText(maskRequestUrl(`${url.pathname}${url.search}`)).slice(0, 300)
  } catch {
    return null
  }
}

async function resolvePlacementId(creativeId, placementCode) {
  if (placementCode) {
    const { rows } = await query(
      `SELECT p.id
         FROM ad_creative_placements cp
         JOIN ad_placements p ON p.id = cp.placement_id
        WHERE cp.creative_id = $1 AND p.code = $2 AND p.is_active`,
      [creativeId, placementCode],
    )
    return rows[0]?.id ?? null
  }

  const { rows } = await query(
    `SELECT cp.placement_id
       FROM ad_creative_placements cp
       JOIN ad_placements p ON p.id = cp.placement_id
      WHERE cp.creative_id = $1 AND p.is_active
      ORDER BY cp.placement_id
      LIMIT 1`,
    [creativeId],
  )
  return rows[0]?.placement_id ?? null
}

function dedupeKey({ ip, creativeId, placementId, kind }) {
  const addr = normalizeAddressForRateLimit(ip)
  return createHmac('sha256', config.ads.dedupeSecret)
    .update(`${addr}|${creativeId}|${placementId}|${kind}`)
    .digest('hex')
}

async function claimEventSlot(key) {
  const { rows } = await query(
    `INSERT INTO ad_event_dedupe (dedupe_key, expires_at)
     VALUES ($1, now() + make_interval(mins => $2::int))
     ON CONFLICT (dedupe_key) DO UPDATE
        SET expires_at = EXCLUDED.expires_at
      WHERE ad_event_dedupe.expires_at < now()
     RETURNING dedupe_key`,
    [key, Math.max(1, config.ads.eventDedupWindowMinutes)],
  )
  return rows.length > 0
}

async function noteSuppressed(campaignId, reason) {
  const column = reason === 'capped' ? 'capped' : 'deduped'
  await query(
    `INSERT INTO ad_event_integrity (campaign_id, day, ${column})
     VALUES ($1, current_date, 1)
     ON CONFLICT (campaign_id, day) DO UPDATE
        SET ${column} = ad_event_integrity.${column} + 1,
            updated_at = now()`,
    [campaignId],
  )
  recordAdEventSuppressed({ reason })
}

async function campaignEventsToday(campaignId) {
  const { rows } = await query(
    `SELECT (SELECT count(*) FROM ad_impressions WHERE campaign_id = $1 AND occurred_at >= date_trunc('day', now()))
          + (SELECT count(*) FROM ad_clicks      WHERE campaign_id = $1 AND occurred_at >= date_trunc('day', now())) AS used`,
    [campaignId],
  )
  return Number(rows[0].used)
}

export async function recordAdEvent(request, kind) {
  const { adId, placement } = parseBody(adEventSchema, request.body)

  const { rows } = await query(
    `SELECT cr.id, cr.campaign_id, cr.is_active,
            cp.advertiser_id, cp.status, cp.starts_at, cp.ends_at
       FROM ad_creatives cr
       JOIN ad_campaigns cp ON cp.id = cr.campaign_id
       WHERE cr.id = $1 AND cr.deleted_at IS NULL`,
    [adId],
  )

  const creative = rows[0]
  if (!creative) throw new HttpError(404, 'آگهی پیدا نشد', { code: 'ad_not_found' })

  const now = Date.now()
  const running =
    creative.is_active &&
    creative.status === 'active' &&
    new Date(creative.starts_at).getTime() <= now &&
    new Date(creative.ends_at).getTime() > now
  if (!running) return { ok: true, recorded: false }

  const placementId = await resolvePlacementId(creative.id, placement)
  if (!placementId) return { ok: true, recorded: false }

  const table = EVENT_TABLES[kind]

  const fresh = await claimEventSlot(
    dedupeKey({ ip: request.ip, creativeId: creative.id, placementId, kind }),
  )
  if (!fresh) {
    await noteSuppressed(creative.campaign_id, 'deduped')
    return { ok: true, recorded: false, deduped: true }
  }

  const dailyCap = config.ads.eventDailyCapPerCampaign
  if (dailyCap > 0 && (await campaignEventsToday(creative.campaign_id)) >= dailyCap) {
    await noteSuppressed(creative.campaign_id, 'capped')
    return { ok: true, recorded: false, suppressed: 'daily_cap' }
  }

  const values = [
    creative.id,
    creative.campaign_id,
    placementId,
    creative.advertiser_id,
    requestPath(request),
  ]
  const insert = () =>
    query(
      `INSERT INTO ${table} (creative_id, campaign_id, placement_id, advertiser_id, path)
       VALUES ($1, $2, $3, $4, $5)`,
      values,
    )

  try {
    await insert()
  } catch (error) {
    if (!PARTITION_ERROR_CODES.has(error?.code)) {
      throw error
    }
    request.log.warn({ err: error }, 'پارتیشن رویداد تبلیغ پیدا نشد؛ ساخت پارتیشن و تلاش دوباره')
    await query('SELECT ensure_ad_event_partition(now()::date)')
    await insert()
  }

  return { ok: true, recorded: true }
}
