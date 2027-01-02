import { query } from '../db/pool.js'
import { HttpError } from '../lib/httpError.js'
import { isNumericId, parseCursorQuery, SLUG_PATTERN } from '../lib/queryParams.js'
import { cursorTimestamp, keysetResponse, publishedAtCursor, scoredCursor } from '../lib/paginatedList.js'
import { decodeCursor, decodeScoredCursor } from '../lib/cursor.js'
import { buildSearch, relevanceScore } from '../lib/search.js'
import { recordSearchQuery } from '../lib/searchStats.js'
import { toBusinessItem } from '../lib/serialize.js'
import { PUBLIC_REVALIDATE } from '../lib/httpCache.js'
import { movedSlugPath } from '../lib/slugHistory.js'
import { registerBusinessSubmissionRoute } from './businessesSubmit.js'

// دایرکتوری کسب‌وکارهای معرفی‌شده. شرط «منتشرشده + تاریخ انتشار» در ویو `published_businesses` است.

const COLUMNS = (description) => `
  b.id, b.slug, b.name, b.tagline, ${description} AS description,
  b.website_url, b.logo_url, b.contact_email, b.contact_phone,
  b.is_verified, b.published_at,
  b.category_slug, b.category_name, b.city_slug, b.city_name
`

const LIST_COLUMNS = COLUMNS('left(b.description, 240)')
const DETAIL_COLUMNS = `${COLUMNS('b.description')},
  b.address, b.maps_url, b.opening_hours, b.instagram_url, b.telegram_url`

export async function businessesRoutes(app) {
  app.addHook('onSend', async (request, reply) => {
    if (reply.getHeader('cache-control')) return
    if ((request.method === 'GET' || request.method === 'HEAD') && reply.statusCode === 200) {
      reply.header('Cache-Control', PUBLIC_REVALIDATE)
    } else if (reply.statusCode >= 500) {
      reply.header('Cache-Control', 'no-store')
    }
  })

  const VERIFIED_ORDER = 'CASE WHEN b.is_verified THEN 1 ELSE 0 END'
  const PUBLISHED_ORDER = "coalesce(b.published_at, '-infinity'::timestamptz)"

  app.get('/', async (request) => {
    const { category, city, limit, cursor, q } = parseCursorQuery(request.query)

    const params = []
    const conditions = []
    if (category) {
      params.push(category)
      conditions.push(`b.category_slug = $${params.length}`)
    }
    if (city) {
      params.push(city)
      conditions.push(`b.city_slug = $${params.length}`)
    }

    const search = q ? buildSearch(q) : null
    let scoreSql = null
    let tsIndex = 0
    let rawIndex = 0
    let likeIndex = 0
    const searchable = `(coalesce(b.name, '') || ' ' || coalesce(b.tagline, '') || ' ' || coalesce(b.description, ''))`
    if (search) {
      params.push(search.tsquery)
      tsIndex = params.length
      params.push(search.like)
      likeIndex = params.length
      conditions.push(
        `(${searchable} ILIKE $${likeIndex} ESCAPE '\\'
          OR b.search_vector @@ to_tsquery('simple', $${tsIndex}))`,
      )
    }

    const filterConditions = [...conditions]
    const filterParams = [...params]
    if (search) {
      params.push(q)
      rawIndex = params.length
      scoreSql = relevanceScore({
        vector: 'b.search_vector',
        title: 'b.name',
        tsIndex,
        rawIndex,
        likeIndex,
        bonus: `+ 0.4 * similarity(coalesce(b.tagline, ''), $${rawIndex})`,
      })
    }
    if (cursor) {
      if (search) {
        const { score, createdAt, id } = decodeScoredCursor(cursor)
        params.push(score)
        const scoreIndex = params.length
        params.push(cursorTimestamp(createdAt))
        const atIndex = params.length
        params.push(id)
        conditions.push(
          `(${scoreSql}, ${PUBLISHED_ORDER}, b.id) < ` +
            `($${scoreIndex}::numeric, $${atIndex}::timestamptz, $${params.length}::bigint)`,
        )
      } else {
        const { bucket, createdAt, id } = decodeCursor(cursor, { withBucket: true })
        params.push(bucket)
        const bucketIndex = params.length
        params.push(cursorTimestamp(createdAt))
        const atIndex = params.length
        params.push(id)
        conditions.push(
          `(${VERIFIED_ORDER}, ${PUBLISHED_ORDER}, b.id) < ` +
            `($${bucketIndex}::int, $${atIndex}::timestamptz, $${params.length}::bigint)`,
        )
      }
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    params.push(limit + 1)
    const includeTotal = request.query?.includeTotal === '1'
    const filterWhere = filterConditions.length ? `WHERE ${filterConditions.join(' AND ')}` : ''

    const listPromise = query(
      `SELECT ${LIST_COLUMNS}${scoreSql ? `, ${scoreSql} AS score` : ''}
         FROM published_businesses b
        ${where}
        ORDER BY ${scoreSql ? `${scoreSql} DESC, ${PUBLISHED_ORDER} DESC` : `${VERIFIED_ORDER} DESC, ${PUBLISHED_ORDER} DESC`}, b.id DESC
        LIMIT $${params.length}`,
      params,
    )
    const countPromise = includeTotal
      ? query(
          `SELECT count(*)::int AS total FROM published_businesses b ${filterWhere}`,
          filterParams,
        )
      : null

    const [{ rows }, countResult] = await Promise.all([listPromise, countPromise])

    const page = keysetResponse(rows, {
      limit,
      map: toBusinessItem,
      cursorOf: scoreSql
        ? scoredCursor
        : (row) => publishedAtCursor(row, row.is_verified ? 1 : 0),
    })

    if (search && !cursor) {
      void recordSearchQuery({ scope: 'businesses', term: q, category, zero: rows.length === 0 })
    }

    if (!countResult) return page
    return { ...page, total: countResult.rows[0].total }
  })

  app.get('/:slug', async (request) => {
    const value = String(request.params.slug)
    const byId = isNumericId(value)

    if (!byId && !SLUG_PATTERN.test(value)) {
      throw new HttpError(400, 'نشانی کسب‌وکار معتبر نیست', { code: 'invalid_slug' })
    }

    const { rows } = await query(
      `SELECT ${DETAIL_COLUMNS}, b.created_at
         FROM published_businesses b
        WHERE ${byId ? 'b.id = $1' : 'b.slug = $1'}`,
      [value],
    )

    const row = rows[0]
    if (!row) {
      const movedTo = byId ? null : await movedSlugPath('business', value)
      if (movedTo) {
        throw new HttpError(404, 'این کسب‌وکار نشانی تازه‌ای دارد', {
          code: 'moved',
          details: { movedTo },
        })
      }
      throw new HttpError(404, 'این کسب‌وکار پیدا نشد', { code: 'not_found' })
    }

    return toBusinessItem(row)
  })

  registerBusinessSubmissionRoute(app)
}
