import { createHash } from 'node:crypto'
import { z } from 'zod'
import { query } from '../db/pool.js'
import { recordAdEvent } from '../lib/adEvents.js'
import { HttpError } from '../lib/httpError.js'
import { parseQuery, pickString, SLUG_PATTERN } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import { toAdItem } from '../lib/serialize.js'

const MAX_BATCH_PLACEMENTS = 24

const adsQuerySchema = z.object({
  placement: z.string().regex(SLUG_PATTERN, 'جایگاه تبلیغ معتبر نیست').optional(),
  placements: z.string().max(600, 'فهرست جایگاه‌ها خیلی بلند است').optional(),
  limit: z.coerce.number().int().min(1).max(10).optional(),
})

async function findPlacement(code) {
  const { rows } = await query(
    'SELECT id, code, max_items FROM ad_placements WHERE code = $1 AND is_active',
    [code],
  )
  const placement = rows[0]
  if (!placement) throw new HttpError(404, 'چنین جایگاه تبلیغی وجود ندارد', { code: 'placement_not_found' })
  return placement
}

function batchPlacementCodes(raw) {
  return [...new Set(raw.split(',').map((code) => code.trim()).filter(Boolean))]
}

async function adsBoard(codes) {
  const [{ rows }, { rows: inactive }] = await Promise.all([
    query(
      `WITH ranked AS (
         SELECT p.code AS placement_code, p.max_items,
                cr.id, cr.type, cr.title, cr.description, cr.sponsor,
                cr.image_url, cr.image_width, cr.image_height,
                cr.target_url, cr.cta_label,
                ROW_NUMBER() OVER (
                  PARTITION BY p.code
                  ORDER BY cr.priority DESC, cp.weight DESC,
                           md5(cr.id::text || current_date::text)
                ) AS rn
           FROM ad_placements p
           JOIN ad_creative_placements cp ON cp.placement_id = p.id
           JOIN active_ad_creatives cr ON cr.id = cp.creative_id
          WHERE p.is_active AND ($1::text[] IS NULL OR p.code = ANY($1::text[]))
       )
       SELECT placement_code, max_items, id, type, title, description, sponsor,
              image_url, image_width, image_height, target_url, cta_label
       FROM ranked
      WHERE rn <= max_items
      ORDER BY placement_code, rn`,
      [codes],
    ),
    query(
      'SELECT code FROM ad_placements WHERE NOT is_active AND ($1::text[] IS NULL OR code = ANY($1::text[]))',
      [codes],
    ),
  ])

  const board = {}
  if (codes) for (const code of codes) board[code] = []
  for (const row of inactive) board[row.code] = null
  for (const row of rows) {
    const bucket = (board[row.placement_code] ??= [])
    if (bucket.length < row.max_items) bucket.push(toAdItem(row, row.placement_code))
  }
  return board
}

export async function adsRoutes(app) {
  app.addHook('onSend', async (request, reply) => {
    if (request.method === 'GET') {
      const etag = reply.getHeader('ETag')
      if (etag && reply.statusCode === 200) {
        const ifNoneMatch = String(request.headers['if-none-match'] ?? '')
        const normalized = String(etag).replace(/^W\//i, '')
        const matched =
          ifNoneMatch.trim() === '*' ||
          ifNoneMatch
            .split(',')
            .map((t) => t.trim().replace(/^W\//i, ''))
            .includes(normalized)
        if (matched) {
          if (reply.statusCode >= 500) {
            reply.header('Cache-Control', 'no-store')
          } else if (!reply.getHeader('cache-control')) {
            reply.header('Cache-Control', 'no-cache')
          }
          reply.code(304)
          return ''
        }
      }
      if (reply.statusCode >= 500) {
        reply.header('Cache-Control', 'no-store')
      } else if (!reply.getHeader('cache-control')) {
        reply.header('Cache-Control', 'no-cache')
      }
    } else {
      reply.header('Cache-Control', 'no-store')
    }
  })

  // نمای شفاف پکیج‌ها، جایگاه‌های فعال، قیمت واقعی از دیتابیس و ظرفیت آزاد زنده برای صفحهٔ /advertise.
  app.get('/packages', async (_request, reply) => {
    const { rows } = await query(
      `SELECT p.code, p.label_fa, p.max_items, p.allowed_types,
              p.base_price, p.monthly_price,
              (SELECT count(DISTINCT cpl.creative_id)::int
                 FROM ad_creative_placements cpl
                 JOIN active_ad_creatives cr ON cr.id = cpl.creative_id
                WHERE cpl.placement_id = p.id) AS live_ads
         FROM ad_placements p
        WHERE p.is_active
        ORDER BY p.id ASC`,
    )

    const items = rows.map((row) => {
      const maxItems = Number(row.max_items)
      const liveAds = Number(row.live_ads ?? 0)
      const availableSlots = Math.max(0, maxItems - liveAds)
      const tier =
        row.code === 'home-hero'
          ? 'premium'
          : row.code.endsWith('-top') || row.code.endsWith('-infeed')
            ? 'featured'
            : 'standard'
      const weeklyPriceSek =
        row.base_price === null || row.base_price === undefined ? null : Number(row.base_price)
      const monthlyPriceSek =
        row.monthly_price === null || row.monthly_price === undefined
          ? null
          : Number(row.monthly_price)
      return {
        code: row.code,
        label: row.label_fa,
        tier,
        weeklyPriceSek,
        monthlyPriceSek,
        maxItems,
        liveAds,
        availableSlots,
        isAvailable: availableSlots > 0,
      }
    })

    reply.header('Cache-Control', 'no-cache')
    return { currency: 'SEK', items }
  })

  app.get('/', async (request, reply) => {
    const {
      placement: placementCode,
      placements: placementsParam,
      limit: requestedLimit,
    } = parseQuery(adsQuerySchema, {
      placement: pickString(request.query.placement),
      placements: pickString(request.query.placements),
      limit: pickString(request.query.limit),
    })

    if (placementCode) {
      const placement = await findPlacement(placementCode)
      const limit = requestedLimit
        ? Math.min(requestedLimit, placement.max_items)
        : placement.max_items
      const board = await adsBoard([placement.code])
      const ads = board[placement.code].slice(0, limit)
      reply.header('ETag', `"${createHash('sha256').update(JSON.stringify(ads)).digest('hex').slice(0, 32)}"`)
      return ads
    }

    const codes = placementsParam ? batchPlacementCodes(placementsParam) : null
    if (codes && codes.length === 0) {
      throw new HttpError(422, 'پارامترهای درخواست معتبر نیست', {
        code: 'invalid_query',
        fields: { placements: 'دست‌کم یک جایگاه بفرستید' },
      })
    }
    if (codes && codes.length > MAX_BATCH_PLACEMENTS) {
      throw new HttpError(422, 'پارامترهای درخواست معتبر نیست', {
        code: 'invalid_query',
        fields: { placements: `حداکثر ${MAX_BATCH_PLACEMENTS} جایگاه در هر درخواست` },
      })
    }
    const invalid = (codes ?? []).find((code) => !SLUG_PATTERN.test(code))
    if (invalid) {
      throw new HttpError(422, 'پارامترهای درخواست معتبر نیست', {
        code: 'invalid_query',
        fields: { placements: `جایگاه تبلیغ معتبر نیست: ${invalid}` },
      })
    }

    const board = await adsBoard(codes)
    if (!requestedLimit) {
      reply.header('ETag', `"${createHash('sha256').update(JSON.stringify(board)).digest('hex').slice(0, 32)}"`)
      return board
    }
    const limited = Object.fromEntries(
      Object.entries(board).map(([code, ads]) => [code, ads ? ads.slice(0, requestedLimit) : null]),
    )
    reply.header('ETag', `"${createHash('sha256').update(JSON.stringify(limited)).digest('hex').slice(0, 32)}"`)
    return limited
  })

  app.post(
    '/impressions',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: ipRateLimitKey } } },
    async (request) => recordAdEvent(request, 'impression'),
  )

  app.post(
    '/clicks',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: ipRateLimitKey } } },
    async (request) => recordAdEvent(request, 'click'),
  )
}
