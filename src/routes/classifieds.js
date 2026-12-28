import { query } from '../db/pool.js'
import { HttpError } from '../lib/httpError.js'
import { isNumericId, parseCursorQuery } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import { keysetResponse, publishedAtCursor, scoredCursor, cursorTimestamp } from '../lib/paginatedList.js'
import { decodeCursor, decodeScoredCursor } from '../lib/cursor.js'
import { buildSearch, relevanceScore } from '../lib/search.js'
import { recordSearchQuery } from '../lib/searchStats.js'
import { expiredListingError } from '../lib/listingExpiry.js'
import { toClassifiedItem } from '../lib/serialize.js'
import { PUBLIC_REVALIDATE } from '../lib/httpCache.js'
import { registerListingStatusRoutes } from './listingStatusRoutes.js'
import { registerClassifiedSubmissionRoute } from './classifiedsSubmit.js'

// آگهی‌های متفرقه فعال؛ شرط وضعیت/انقضا در ویو `active_classified_ads`.

const COLUMNS = (description) => `
  a.id, a.slug, a.title, ${description} AS description,
  a.price_amount, a.price_type, a.currency,
  a.published_at, a.category_slug, l.slug AS city_slug,
  a.contact_name, a.contact_email, a.contact_phone,
  (
    SELECT json_build_object('url', cai.url, 'width', cai.width, 'height', cai.height)
    FROM classified_ad_images cai
    WHERE cai.ad_id = a.id
    ORDER BY cai.sort_order, cai.id
    LIMIT 1
  ) AS image
`

const LIST_COLUMNS = COLUMNS('left(a.description, 200)')
const DETAIL_COLUMNS = `${COLUMNS('a.description')},
  COALESCE((
    SELECT json_agg(
      json_build_object('url', cai.url, 'width', cai.width, 'height', cai.height)
      ORDER BY cai.sort_order, cai.id
    )
    FROM classified_ad_images cai
    WHERE cai.ad_id = a.id
  ), '[]'::json) AS images,
  a.expires_at, a.updated_at, l.name_sv AS city_name_sv, l.county AS city_county`

const ALLOWED_PRICE_TYPES = new Set(['fixed', 'negotiable', 'free', 'per_month'])
const ALLOWED_SORTS = new Set(['newest', 'price_asc', 'price_desc'])

function parsePriceSortCursor(cursor) {
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8')
  const match = /^off:(\d+)$/.exec(decoded)
  if (!match) {
    throw new HttpError(400, 'نشانگر صفحه‌بندی معتبر نیست', { code: 'invalid_cursor' })
  }
  const parsedOffset = Number(match[1])
  if (!Number.isInteger(parsedOffset) || parsedOffset < 0 || parsedOffset > 100_000) {
    throw new HttpError(400, 'نشانگر صفحه‌بندی معتبر نیست', { code: 'invalid_cursor' })
  }
  return parsedOffset
}

export async function classifiedsRoutes(app) {
  app.addHook('onSend', async (request, reply) => {
    if (reply.getHeader('cache-control')) return
    if ((request.method === 'GET' || request.method === 'HEAD') && reply.statusCode === 200) {
      reply.header('Cache-Control', PUBLIC_REVALIDATE)
    } else if (reply.statusCode >= 500) {
      reply.header('Cache-Control', 'no-store')
    }
  })

  app.get('/', async (request) => {
    const { category, city, limit, cursor, q } = parseCursorQuery(request.query)
    const rawPriceType = typeof request.query?.priceType === 'string' ? request.query.priceType.trim() : ''
    if (rawPriceType && !ALLOWED_PRICE_TYPES.has(rawPriceType)) {
      throw new HttpError(400, 'نوع قیمت معتبر نیست', { code: 'invalid_price_type' })
    }
    const rawMinPrice = typeof request.query?.minPrice === 'string' ? request.query.minPrice.trim() : ''
    const rawMaxPrice = typeof request.query?.maxPrice === 'string' ? request.query.maxPrice.trim() : ''
    const minPrice = rawMinPrice ? Number(rawMinPrice) : null
    const maxPrice = rawMaxPrice ? Number(rawMaxPrice) : null
    if (minPrice !== null && (!Number.isFinite(minPrice) || minPrice < 0)) {
      throw new HttpError(400, 'حداقل قیمت معتبر نیست', { code: 'invalid_price' })
    }
    if (maxPrice !== null && (!Number.isFinite(maxPrice) || maxPrice < 0)) {
      throw new HttpError(400, 'حداکثر قیمت معتبر نیست', { code: 'invalid_price' })
    }
    if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
      throw new HttpError(400, 'حداقل قیمت نمی‌تواند بیشتر از حداکثر قیمت باشد', { code: 'invalid_price' })
    }
    const rawSort = typeof request.query?.sort === 'string' ? request.query.sort.trim() : ''
    const sort = rawSort || 'newest'
    if (!ALLOWED_SORTS.has(sort)) {
      throw new HttpError(400, 'مرتب‌سازی معتبر نیست', { code: 'invalid_sort' })
    }

    const params = []
    const conditions = []
    if (category) {
      params.push(category)
      conditions.push(`a.category_slug = $${params.length}`)
    }
    if (city) {
      params.push(city)
      conditions.push(`l.slug = $${params.length}`)
    }
    if (rawPriceType) {
      params.push(rawPriceType)
      conditions.push(`a.price_type = $${params.length}`)
    }
    if (minPrice !== null) {
      params.push(minPrice)
      conditions.push(`a.price_amount IS NOT NULL AND a.price_amount >= $${params.length}`)
    }
    if (maxPrice !== null) {
      params.push(maxPrice)
      conditions.push(`a.price_amount IS NOT NULL AND a.price_amount <= $${params.length}`)
    }

    const search = q ? buildSearch(q) : null
    let scoreSql = null
    let tsIndex = 0
    let rawIndex = 0
    let likeIndex = 0
    if (search) {
      params.push(search.tsquery)
      tsIndex = params.length
      params.push(search.like)
      likeIndex = params.length
      conditions.push(
        `(a.title ILIKE $${likeIndex} ESCAPE '\\'
          OR a.search_vector @@ to_tsquery('simple', $${tsIndex}))`,
      )
    }
    if (search && sort === 'newest') {
      params.push(q)
      rawIndex = params.length
      scoreSql = relevanceScore({
        vector: 'a.search_vector',
        title: 'a.title',
        tsIndex,
        rawIndex,
        likeIndex,
      })
    }

    let priceSortOffset = 0
    if (sort !== 'newest') {
      if (cursor) priceSortOffset = parsePriceSortCursor(cursor)
    } else if (cursor) {
      if (search) {
        const { score, createdAt, id } = decodeScoredCursor(cursor)
        params.push(score)
        const scoreIndex = params.length
        params.push(cursorTimestamp(createdAt))
        const atIndex = params.length
        params.push(id)
        conditions.push(
          `(${scoreSql}, a.published_at, a.id) < ($${scoreIndex}::numeric, $${atIndex}::timestamptz, $${params.length}::bigint)`,
        )
      } else {
        const { createdAt, id } = decodeCursor(cursor)
        params.push(createdAt)
        const atIndex = params.length
        params.push(id)
        conditions.push(
          `(a.published_at, a.id) < ($${atIndex}::timestamptz, $${params.length}::bigint)`,
        )
      }
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const orderBy =
      sort === 'price_asc'
        ? 'a.price_amount ASC NULLS LAST, a.published_at DESC, a.id DESC'
        : sort === 'price_desc'
          ? 'a.price_amount DESC NULLS LAST, a.published_at DESC, a.id DESC'
          : scoreSql
            ? `${scoreSql} DESC, a.published_at DESC, a.id DESC`
            : 'a.published_at DESC, a.id DESC'

    params.push(limit + 1)
    let offsetSql = ''
    if (sort !== 'newest' && priceSortOffset > 0) {
      params.push(priceSortOffset)
      offsetSql = `OFFSET $${params.length}`
    }

    const { rows } = await query(
      `SELECT ${LIST_COLUMNS}${scoreSql ? `, ${scoreSql} AS score` : ''}
         FROM active_classified_ads a
         LEFT JOIN locations l ON l.id = a.location_id
        ${where}
        ORDER BY ${orderBy}
        LIMIT $${sort !== 'newest' && priceSortOffset > 0 ? params.length - 1 : params.length} ${offsetSql}`,
      params,
    )

    const page =
      sort !== 'newest'
        ? (() => {
            const hasMore = rows.length > limit
            const slice = hasMore ? rows.slice(0, limit) : rows
            return {
              items: slice.map((row) => toClassifiedItem(row)),
              limit,
              hasMore,
              nextCursor: hasMore
                ? Buffer.from(`off:${priceSortOffset + limit}`, 'utf8').toString('base64url')
                : null,
            }
          })()
        : keysetResponse(rows, {
            limit,
            map: (row) => toClassifiedItem(row),
            cursorOf: scoreSql ? scoredCursor : publishedAtCursor,
          })

    if (search && !cursor) {
      void recordSearchQuery({ scope: 'classifieds', term: q, category, zero: rows.length === 0 })
    }
    return page
  })

  registerClassifiedSubmissionRoute(app)
  registerListingStatusRoutes(app, 'classified')

  app.get('/:slug/similar', async (request) => {
    const value = String(request.params.slug)
    const lookupCol = isNumericId(value) ? 'a.id' : 'a.slug'

    const { rows: base } = await query(
      `SELECT a.id, a.category_id
         FROM classified_ads a
        WHERE ${lookupCol} = $1
          AND (
            (a.status = 'active' AND a.published_at <= now())
            OR a.status = 'expired'
          )`,
      [value],
    )
    const current = base[0]
    if (!current) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })

    const { rows } = await query(
      `SELECT ${LIST_COLUMNS}
         FROM active_classified_ads a
         LEFT JOIN locations l ON l.id = a.location_id
        WHERE a.category_id = $1 AND a.id <> $2
        ORDER BY a.published_at DESC, a.id DESC
        LIMIT 4`,
      [current.category_id, current.id],
    )

    return { items: rows.map((row) => toClassifiedItem(row)) }
  })

  app.get('/:slug', async (request) => {
    const value = String(request.params.slug)
    const lookupCol = isNumericId(value) ? 'a.id' : 'a.slug'

    const { rows } = await query(
      `SELECT ${DETAIL_COLUMNS}
         FROM active_classified_ads a
         LEFT JOIN locations l ON l.id = a.location_id
        WHERE ${lookupCol} = $1`,
      [value],
    )

    const row = rows[0]
    if (!row) {
      const { rows: expired } = await query(
        `SELECT a.id, a.title, a.expires_at, c.slug AS category_slug
           FROM classified_ads a
           JOIN classified_categories c ON c.id = a.category_id
          WHERE ${lookupCol} = $1
            AND (
              a.status = 'expired'
              OR (a.status = 'active' AND a.published_at <= now()
                  AND a.expires_at IS NOT NULL AND a.expires_at <= now())
            )`,
        [value],
      )
      if (expired[0]) throw expiredListingError('classified', expired[0])

      throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
    }

    return toClassifiedItem(row, { withContact: true, withDescription: true })
  })

  app.post(
    '/:slug/view',
    { config: { rateLimit: { max: 60, timeWindow: '5 minutes', keyGenerator: ipRateLimitKey } } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const value = String(request.params.slug)
      const lookupCol = isNumericId(value) ? 'id' : 'slug'
      await query(
        `UPDATE classified_ads
            SET views_count = views_count + 1
          WHERE ${lookupCol} = $1
            AND status = 'active'
            AND published_at <= now()
            AND (expires_at IS NULL OR expires_at > now())`,
        [value],
      )
      return reply.code(204).send()
    },
  )
}
