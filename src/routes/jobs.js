import { query } from '../db/pool.js'
import { HttpError } from '../lib/httpError.js'
import { isNumericId, parseCursorQuery } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import { keysetResponse, publishedAtCursor, scoredCursor, cursorTimestamp } from '../lib/paginatedList.js'
import { decodeCursor, decodeScoredCursor } from '../lib/cursor.js'
import { buildSearch, relevanceScore } from '../lib/search.js'
import { recordSearchQuery } from '../lib/searchStats.js'
import { expiredListingError } from '../lib/listingExpiry.js'
import { toJobItem } from '../lib/serialize.js'
import { PUBLIC_REVALIDATE } from '../lib/httpCache.js'
import { registerListingStatusRoutes } from './listingStatusRoutes.js'
import { EMPLOYMENT_TYPES, registerJobSubmissionRoute } from './jobsSubmit.js'

// آگهی‌های کاری فعال. شرط «active + در بازه انتشار/انقضا» در ویو `active_job_ads` است.

const COLUMNS = (description) => `
  j.id, j.slug, j.title, ${description} AS description, j.employment_type, j.is_remote,
  j.salary_min, j.salary_max, j.salary_currency, j.salary_period,
  j.published_at, j.expires_at, j.company_display_name, j.company_logo_url, j.company_website_url,
  j.apply_url, j.contact_email, j.contact_phone,
  c.slug AS category_slug, l.slug AS city_slug, j.city_name_sv, j.city_county,
  COALESCE((
    SELECT json_agg(lang.name_fa ORDER BY lang.name_fa)
      FROM job_ad_languages jl
      JOIN languages lang ON lang.code = jl.language_code
     WHERE jl.job_ad_id = j.id
  ), '[]'::json) AS language_names
`

const LIST_COLUMNS = COLUMNS('left(j.description, 200)')
const DETAIL_COLUMNS = COLUMNS('j.description')

export async function jobsRoutes(app) {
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
    const rawEmploymentType =
      typeof request.query?.employmentType === 'string' ? request.query.employmentType.trim() : ''
    let dbEmploymentType = null
    if (rawEmploymentType) {
      dbEmploymentType = EMPLOYMENT_TYPES[rawEmploymentType] ?? null
      if (!dbEmploymentType) {
        throw new HttpError(400, 'نوع همکاری معتبر نیست', { code: 'invalid_employment_type' })
      }
    }
    const remoteOnly = request.query?.remote === '1' || request.query?.remote === 'true'

    const params = []
    const conditions = []
    if (category) {
      params.push(category)
      conditions.push(`c.slug = $${params.length}`)
    }
    if (city) {
      params.push(city)
      conditions.push(`l.slug = $${params.length}`)
    }
    if (dbEmploymentType) {
      params.push(dbEmploymentType)
      conditions.push(`j.employment_type = $${params.length}`)
    }
    if (remoteOnly) {
      conditions.push('j.is_remote = true')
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
        `(j.title ILIKE $${likeIndex} ESCAPE '\\'
          OR coalesce(j.company_display_name, '') ILIKE $${likeIndex} ESCAPE '\\'
          OR j.search_vector @@ to_tsquery('simple', $${tsIndex}))`,
      )
    }
    const filterConditions = [...conditions]
    const filterParams = [...params]
    if (search) {
      params.push(q)
      rawIndex = params.length
      scoreSql = relevanceScore({
        vector: 'j.search_vector',
        title: 'j.title',
        tsIndex,
        rawIndex,
        likeIndex,
        bonus: `+ CASE WHEN coalesce(j.company_display_name, '') ILIKE $${likeIndex} ESCAPE '\\' THEN 0.1 ELSE 0 END`,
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
          `(${scoreSql}, j.published_at, j.id) < ($${scoreIndex}::numeric, $${atIndex}::timestamptz, $${params.length}::bigint)`,
        )
      } else {
        const { createdAt, id } = decodeCursor(cursor)
        params.push(createdAt)
        const atIndex = params.length
        params.push(id)
        conditions.push(
          `(j.published_at, j.id) < ($${atIndex}::timestamptz, $${params.length}::bigint)`,
        )
      }
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    params.push(limit + 1)
    const includeTotal = request.query?.includeTotal === '1'
    const filterWhere = filterConditions.length ? `WHERE ${filterConditions.join(' AND ')}` : ''

    const listPromise = query(
      `SELECT ${LIST_COLUMNS}${scoreSql ? `, ${scoreSql} AS score` : ''}
         FROM active_job_ads j
         JOIN job_categories c ON c.id = j.category_id
         LEFT JOIN locations l ON l.id = j.location_id
        ${where}
        ORDER BY ${scoreSql ? `${scoreSql} DESC, j.published_at DESC` : 'j.published_at DESC'}, j.id DESC
        LIMIT $${params.length}`,
      params,
    )
    const countPromise = includeTotal
      ? query(
          `SELECT count(*)::int AS total
             FROM active_job_ads j
             JOIN job_categories c ON c.id = j.category_id
             LEFT JOIN locations l ON l.id = j.location_id
            ${filterWhere}`,
          filterParams,
        )
      : null

    const [{ rows }, countResult] = await Promise.all([listPromise, countPromise])

    const page = keysetResponse(rows, {
      limit,
      map: (row) => toJobItem(row),
      cursorOf: scoreSql ? scoredCursor : publishedAtCursor,
    })

    if (search && !cursor) {
      void recordSearchQuery({ scope: 'jobs', term: q, category, zero: rows.length === 0 })
    }

    if (!countResult) return page
    return { ...page, total: countResult.rows[0].total }
  })

  registerJobSubmissionRoute(app)
  registerListingStatusRoutes(app, 'job')

  app.get('/:slug/similar', async (request) => {
    const value = String(request.params.slug)
    const lookupCol = isNumericId(value) ? 'j.id' : 'j.slug'

    const { rows: base } = await query(
      `SELECT j.id, j.category_id
         FROM job_ads j
        WHERE ${lookupCol} = $1
          AND (
            (j.status = 'active' AND j.published_at <= now())
            OR j.status = 'expired'
          )`,
      [value],
    )
    const current = base[0]
    if (!current) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })

    const { rows } = await query(
      `SELECT ${LIST_COLUMNS}
         FROM active_job_ads j
         JOIN job_categories c ON c.id = j.category_id
         LEFT JOIN locations l ON l.id = j.location_id
        WHERE j.category_id = $1 AND j.id <> $2
        ORDER BY j.published_at DESC, j.id DESC
        LIMIT 4`,
      [current.category_id, current.id],
    )

    return { items: rows.map((row) => toJobItem(row)) }
  })

  app.get('/:slug', async (request) => {
    const value = String(request.params.slug)
    const lookupCol = isNumericId(value) ? 'j.id' : 'j.slug'

    const { rows } = await query(
      `SELECT ${DETAIL_COLUMNS}
         FROM active_job_ads j
         JOIN job_categories c ON c.id = j.category_id
         LEFT JOIN locations l ON l.id = j.location_id
        WHERE ${lookupCol} = $1`,
      [value],
    )

    const row = rows[0]
    if (!row) {
      const { rows: expired } = await query(
        `SELECT j.id, j.title, j.expires_at, c.slug AS category_slug
           FROM job_ads j
           JOIN job_categories c ON c.id = j.category_id
          WHERE ${lookupCol} = $1
            AND (
              j.status = 'expired'
              OR (j.status = 'active' AND j.published_at <= now()
                  AND j.expires_at IS NOT NULL AND j.expires_at <= now())
            )`,
        [value],
      )
      if (expired[0]) throw expiredListingError('job', expired[0])

      throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
    }

    return toJobItem(row, { withContact: true, withDescription: true })
  })

  app.post(
    '/:slug/view',
    { config: { rateLimit: { max: 60, timeWindow: '5 minutes', keyGenerator: ipRateLimitKey } } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const value = String(request.params.slug)
      const lookupCol = isNumericId(value) ? 'id' : 'slug'
      await query(
        `UPDATE job_ads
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
