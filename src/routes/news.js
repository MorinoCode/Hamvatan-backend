import { query } from '../db/pool.js'
import { HttpError } from '../lib/httpError.js'
import { parseCursorQuery, SLUG_PATTERN } from '../lib/queryParams.js'
import { keysetResponse, publishedAtCursor, scoredCursor, cursorTimestamp } from '../lib/paginatedList.js'
import { decodeCursor, decodeScoredCursor } from '../lib/cursor.js'
import { buildSearch, relevanceScore } from '../lib/search.js'
import { recordSearchQuery } from '../lib/searchStats.js'
import { toNewsItem } from '../lib/serialize.js'
import { movedSlugPath } from '../lib/slugHistory.js'
import { PUBLIC_REVALIDATE } from '../lib/httpCache.js'

// اخبار منتشرشده. شرط «published + تاریخ گذشته» در ویو `published_news` است
// تا این منطق جای دیگری تکرار نشود.

// `body_sv` هم مثل title_sv/excerpt_sv در فهرست و جزئیات می‌آید تا سریالایزر
// یک تعریف از «نسخهٔ سوئدی کامل» داشته باشد (تیتر + خلاصه + متن) و فید/RSS هم
// همیشه همان صفحه‌ای را اعلام کند که واقعاً وجود دارد.
const PUBLIC_COLUMNS = `
  v.id, v.slug, v.title, v.summary, v.title_sv, v.excerpt_sv, v.body_sv,
  v.reading_time_minutes, v.cover_image_url, v.image_alt, v.published_at, v.category_slug, v.category_name_sv,
  v.source_url, s.name AS source_name
`

export async function newsRoutes(app) {
  // محتوای عمومی است، ولی انتشار/ویرایش از پنل باید در همان رفرش دیده شود؛
  // پس ذخیره مجاز است اما هر بار با ETag اعتبارسنجی می‌شود (۳۰۴ ارزان).
  app.addHook('onSend', async (_request, reply) => {
    if (reply.statusCode === 200) {
      reply.header('Cache-Control', PUBLIC_REVALIDATE)
    } else if (reply.statusCode >= 500) {
      reply.header('Cache-Control', 'no-store')
    }
  })

  // keyset: ترتیب (published_at DESC, id DESC) با cursor ادامه پیدا می‌کند؛
  // هیچ شمارش کل یا OFFSET‌ای در کار نیست.
  app.get('/', async (request) => {
    const { category, limit, cursor, q } = parseCursorQuery(request.query)

    const params = []
    const conditions = []
    if (category) {
      params.push(category)
      conditions.push(`v.category_slug = $${params.length}`)
    }
    // جست‌وجو در عنوان+خلاصه (`search_vector`) با پیشوند `:*` برای کلمهٔ
    // نیمه‌کاره و ترتیب بر اساس امتیاز ارتباط.
    const search = q ? buildSearch(q) : null
    let scoreSql = null
    let tsIndex = 0
    let rawIndex = 0
    let likeIndex = 0
    if (search) {
      params.push(search.tsquery)
      tsIndex = params.length
      params.push(q)
      rawIndex = params.length
      params.push(search.like)
      likeIndex = params.length
      conditions.push(
        `(v.search_vector @@ to_tsquery('simple', $${tsIndex})
          OR v.title ILIKE $${likeIndex} ESCAPE '\\')`,
      )
      scoreSql = relevanceScore({
        vector: 'v.search_vector',
        title: 'v.title',
        tsIndex,
        rawIndex,
        likeIndex,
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
          `(${scoreSql}, v.published_at, v.id) < ($${scoreIndex}::numeric, $${atIndex}::timestamptz, $${params.length}::bigint)`,
        )
      } else {
        const { createdAt, id } = decodeCursor(cursor)
        params.push(createdAt)
        const atIndex = params.length
        params.push(id)
        conditions.push(
          `(v.published_at, v.id) < ($${atIndex}::timestamptz, $${params.length}::bigint)`,
        )
      }
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    params.push(limit + 1)

    const { rows } = await query(
      `SELECT ${PUBLIC_COLUMNS}${scoreSql ? `, ${scoreSql} AS score` : ''}
         FROM published_news v
         LEFT JOIN news_sources s ON s.id = v.source_id
        ${where}
        ORDER BY ${scoreSql ? `${scoreSql} DESC, v.published_at DESC` : 'v.published_at DESC'}, v.id DESC
        LIMIT $${params.length}`,
      params,
    )

    const page = keysetResponse(rows, {
      limit,
      map: toNewsItem,
      cursorOf: scoreSql ? scoredCursor : publishedAtCursor,
    })

    // فقط صفحهٔ اول و فقط برای درخواست‌های واقعاً جست‌وجو («بینتیجه» یعنی کل
    // نتیجه صفر است، نه این صفحه). نوشتن غیرمسدودکننده است و خطایش صفحه را
    // نمی‌شکند.
    if (search && !cursor) {
      void recordSearchQuery({ scope: 'news', term: q, category, zero: rows.length === 0 })
    }
    return page
  })

  app.get('/:slug', async (request) => {
    const slug = String(request.params.slug)
    if (!SLUG_PATTERN.test(slug)) {
      throw new HttpError(400, 'نشانی خبر معتبر نیست', { code: 'invalid_slug' })
    }

    const { rows } = await query(
      // updated_at برای dateModified در JSON-LD؛ فقط جزئیات آن را می‌برد.
      `SELECT ${PUBLIC_COLUMNS}, v.body, v.updated_at
         FROM published_news v
         LEFT JOIN news_sources s ON s.id = v.source_id
        WHERE v.slug = $1`,
      [slug],
    )

    const row = rows[0]
    if (!row) {
      // نشانی قدیمی؟ slug در پنل قابل ویرایش است؛ اگر این نشانی قبلاً برای همین
      // خبر بوده، `movedTo` نشانی فعلی است و لایهٔ HTML (SSR) از آن ۳۰۱ می‌سازد.
      // نشانی محتوای آرشیوشده/حذف‌شده عمداً ریدایرکت نمی‌شود.
      const movedTo = await movedSlugPath('news', slug)
      if (movedTo) {
        throw new HttpError(404, 'این خبر نشانی تازه‌ای دارد', {
          code: 'moved',
          details: { movedTo },
        })
      }
      throw new HttpError(404, 'این خبر پیدا نشد', { code: 'not_found' })
    }

    return toNewsItem(row)
  })
}
