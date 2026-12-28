import { z } from 'zod'
import { query } from '../db/pool.js'
import { PUBLIC_REVALIDATE } from '../lib/httpCache.js'
import { parseQuery, pickString } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import { buildSearch, relevanceScore } from '../lib/search.js'
import { recordSearchQuery } from '../lib/searchStats.js'
import { toBusinessItem, toClassifiedItem, toJobItem, toNewsItem } from '../lib/serialize.js'

const searchQuerySchema = z.object({
  q: z.string().trim().min(2, 'عبارت جست‌وجو باید حداقل ۲ نویسه باشد').max(80, 'عبارت جست‌وجو بیش از حد طولانی است'),
  limit: z.coerce.number().int().min(1).max(12).default(6),
})

/**
 * جست‌وجوی سراسری یکپارچه در هر چهار بخش اصلی پلتفرم:
 * اخبار، آگهی‌های کاری، آگهی‌های متفرقه و کسب‌وکارها.
 */
export async function searchRoutes(app) {
  app.addHook('onSend', async (_request, reply) => {
    if (reply.statusCode === 200) {
      reply.header('Cache-Control', PUBLIC_REVALIDATE)
    } else if (reply.statusCode >= 500) {
      reply.header('Cache-Control', 'no-store')
    }
  })

  app.get(
    '/',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute', keyGenerator: ipRateLimitKey } } },
    async (request) => {
    const { q, limit } = parseQuery(searchQuerySchema, {
      q: pickString(request.query.q),
      limit: pickString(request.query.limit),
    })

    const search = buildSearch(q)
    if (!search) {
      return { q, limit, news: [], jobs: [], classifieds: [], businesses: [], total: 0 }
    }

    const newsScore = relevanceScore({
      vector: 'v.search_vector',
      title: 'v.title',
      tsIndex: 1,
      rawIndex: 2,
      likeIndex: 3,
    })
    const jobsScore = relevanceScore({
      vector: 'j.search_vector',
      title: 'j.title',
      tsIndex: 1,
      rawIndex: 2,
      likeIndex: 3,
      bonus: `+ CASE WHEN coalesce(j.company_display_name, '') ILIKE $3 ESCAPE '\\' THEN 0.1 ELSE 0 END`,
    })
    const classifiedsScore = relevanceScore({
      vector: 'a.search_vector',
      title: 'a.title',
      tsIndex: 1,
      rawIndex: 2,
      likeIndex: 3,
    })
    const businessesScore = relevanceScore({
      vector: 'b.search_vector',
      title: 'b.name',
      tsIndex: 1,
      rawIndex: 2,
      likeIndex: 3,
      bonus: `+ 0.4 * similarity(coalesce(b.tagline, ''), $2)`,
    })

    const params = [search.tsquery, q, search.like, limit]

    const [newsRes, jobsRes, classifiedsRes, businessesRes] = await Promise.all([
      query(
        `SELECT v.id, v.slug, v.title, v.summary, v.title_sv, v.excerpt_sv, v.body_sv,
                v.reading_time_minutes, v.cover_image_url, v.image_alt, v.published_at,
                v.category_slug, v.category_name_sv, v.source_url, s.name AS source_name,
                ${newsScore} AS score
           FROM published_news v
           LEFT JOIN news_sources s ON s.id = v.source_id
          WHERE v.search_vector @@ to_tsquery('simple', $1)
             OR v.title ILIKE $3 ESCAPE '\\'
          ORDER BY score DESC, v.published_at DESC, v.id DESC
          LIMIT $4`,
        params,
      ),
      query(
        `SELECT j.id, j.slug, j.title, left(j.description, 200) AS description,
                j.employment_type, j.is_remote, j.salary_min, j.salary_max,
                j.salary_currency, j.salary_period, j.published_at, j.expires_at,
                j.company_display_name, j.company_logo_url, j.company_website_url,
                c.slug AS category_slug, l.slug AS city_slug, j.city_name_sv, j.city_county,
                '[]'::json AS language_names,
                ${jobsScore} AS score
           FROM active_job_ads j
           JOIN job_categories c ON c.id = j.category_id
           LEFT JOIN locations l ON l.id = j.location_id
          WHERE j.title ILIKE $3 ESCAPE '\\'
             OR coalesce(j.company_display_name, '') ILIKE $3 ESCAPE '\\'
             OR j.search_vector @@ to_tsquery('simple', $1)
          ORDER BY score DESC, j.published_at DESC, j.id DESC
          LIMIT $4`,
        params,
      ),
      query(
        `SELECT a.id, a.slug, a.title, left(a.description, 200) AS description,
                a.price_amount, a.price_type, a.currency, a.published_at,
                a.category_slug, l.slug AS city_slug,
                (
                  SELECT json_build_object('url', cai.url, 'width', cai.width, 'height', cai.height)
                    FROM classified_ad_images cai
                   WHERE cai.ad_id = a.id
                   ORDER BY cai.sort_order, cai.id
                   LIMIT 1
                ) AS image,
                ${classifiedsScore} AS score
           FROM active_classified_ads a
           LEFT JOIN locations l ON l.id = a.location_id
          WHERE a.title ILIKE $3 ESCAPE '\\'
             OR a.search_vector @@ to_tsquery('simple', $1)
          ORDER BY score DESC, a.published_at DESC, a.id DESC
          LIMIT $4`,
        params,
      ),
      query(
        `SELECT b.id, b.slug, b.name, b.tagline, left(b.description, 240) AS description,
                b.website_url, b.logo_url, b.contact_email, b.contact_phone,
                b.is_verified, b.published_at,
                b.category_slug, b.category_name, b.city_slug, b.city_name,
                ${businessesScore} AS score
           FROM published_businesses b
          WHERE (coalesce(b.name, '') || ' ' || coalesce(b.tagline, '') || ' ' || coalesce(b.description, '')) ILIKE $3 ESCAPE '\\'
             OR b.search_vector @@ to_tsquery('simple', $1)
          ORDER BY score DESC, coalesce(b.published_at, '-infinity'::timestamptz) DESC, b.id DESC
          LIMIT $4`,
        params,
      ),
    ])

    const news = newsRes.rows.map((row) => toNewsItem(row))
    const jobs = jobsRes.rows.map((row) => toJobItem(row))
    const classifieds = classifiedsRes.rows.map((row) => toClassifiedItem(row))
    const businesses = businessesRes.rows.map((row) => toBusinessItem(row))
    const total = news.length + jobs.length + classifieds.length + businesses.length

    void recordSearchQuery({ scope: 'news', term: q, zero: total === 0 })

    return { q, limit, news, jobs, classifieds, businesses, total }
  })
}
