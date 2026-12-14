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

// دایرکتوری کسب‌وکارهای معرفی‌شده. شرط «منتشرشده + تاریخ انتشار» در ویو
// `published_businesses` است تا این منطق جای دیگری تکرار نشود.

// ستون‌های مشترک؛ `description` پارامتر است چون فهرست فقط برش کوتاه متن را
// می‌خواند (کارت حداکثر ۳ خط نشان می‌دهد) و متن کامل در صفحهٔ پروفایل می‌ماند.
const COLUMNS = (description) => `
  b.id, b.slug, b.name, b.tagline, ${description} AS description,
  b.website_url, b.logo_url, b.contact_email, b.contact_phone,
  b.is_verified, b.published_at,
  b.category_slug, b.category_name, b.city_slug, b.city_name
`

// فهرست: ۲۴۰ نویسهٔ اول کافی است (کارت ۳ خط clamp دارد)؛ صفحهٔ ۲۰/۵۰ آیتمی
// این‌طور متن معرفی کامل ۵۰ کسب‌وکار را حمل نمی‌کند.
const LIST_COLUMNS = COLUMNS('left(b.description, 240)')
// جزئیات: متن کامل برای پاراگراف‌های پروفایل.
const DETAIL_COLUMNS = COLUMNS('b.description')

export async function businessesRoutes(app) {
  // انتشار/ویرایش از پنل باید فوراً روی سایت دیده شود؛ پس مرورگر نسخه قدیمی را
  // بدون اعتبارسنجی دوباره استفاده نمی‌کند (مثل تبلیغات).
  app.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', PUBLIC_REVALIDATE)
  })

  // keyset با سه کلید: تأییدشده‌ها اول، سپس جدیدترین انتشار، سپس id.
  // published_at می‌تواند تهی باشد؛ تهی مثل -infinity انتها می‌آید و در cursor
  // با NULL_PUBLISHED_AT نشان داده می‌شود.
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
    // جست‌وجوی دایرکتوری روی نام + تگ‌لاین + متن معرفی، با همان قرارداد سه
    // فهرست دیگر: `search_vector` (migration 036) برای تطبیق پیشوندی و ترتیب
    // ارتباطی، و ILIKE روی عبارت کامل برای «وسط واژه»/غلط تایپی که tsvector
    // نمی‌گیرد (ایندکس trgm در migration 024). هر دو شرط OR می‌شوند تا هیچ
    // تطبیقی که قبلاً کار می‌کرد از دست نرود. کاراکترهای `%`/`_`/`\` با
    // likeContains فرار شده‌اند و ESCAPE پیش‌فرض Postgres همان `\` است.
    const search = q ? buildSearch(q) : null
    let scoreSql = null
    let tsIndex = 0
    let rawIndex = 0
    let likeIndex = 0
    const searchable = `(coalesce(b.name, '') || ' ' || coalesce(b.tagline, '') || ' ' || coalesce(b.description, ''))`
    if (search) {
      params.push(search.tsquery)
      tsIndex = params.length
      params.push(q)
      rawIndex = params.length
      params.push(search.like)
      likeIndex = params.length
      conditions.push(
        `(${searchable} ILIKE $${likeIndex}
          OR b.search_vector @@ to_tsquery('simple', $${tsIndex}))`,
      )
      // نام وزن اصلی را دارد؛ تگ‌لاین پاداش کوچک می‌گیرد تا «خدمات» در تگ‌لاین
      // بالاتر از تطبیق فقط-متن بیاید (همان ترتیبی که تست‌ها قفل کرده‌اند).
      scoreSql = relevanceScore({
        vector: 'b.search_vector',
        title: 'b.name',
        tsIndex,
        rawIndex,
        likeIndex,
        bonus: `+ 0.4 * similarity(coalesce(b.tagline, ''), $${rawIndex})`,
      })
    }
    // شمارش اختیاری برای صفحه‌های دسته×شهر. فهرست عادی total نمی‌فرستد؛
    // شمارش فقط با `includeTotal=1` و پیش از شرط cursor اجرا می‌شود.
    const filterConditions = [...conditions]
    const filterParams = [...params]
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

    const { rows } = await query(
      `SELECT ${LIST_COLUMNS}${scoreSql ? `, ${scoreSql} AS score` : ''}
         FROM published_businesses b
        ${where}
        ORDER BY ${scoreSql ? `${scoreSql} DESC, ${PUBLISHED_ORDER} DESC` : `${VERIFIED_ORDER} DESC, ${PUBLISHED_ORDER} DESC`}, b.id DESC
        LIMIT $${params.length}`,
      params,
    )

    const page = keysetResponse(rows, {
      limit,
      map: toBusinessItem,
      cursorOf: scoreSql
        ? scoredCursor
        : (row) => publishedAtCursor(row, row.is_verified ? 1 : 0),
    })

    // آمار «جست‌وجوی بینتیجه» فقط برای صفحهٔ اول ثبت می‌شود؛ صفحه‌های بعدی
    // ادامهٔ همان جست‌وجو هستند و نباید شمارنده را چند برابر کنند.
    if (search && !cursor) {
      void recordSearchQuery({ scope: 'businesses', term: q, category, zero: rows.length === 0 })
    }

    // BUG-05-04: IncludeTotal amplification fix
    // Only allow includeTotal for internal/SSR requests (with x-ssr-request header)
    // This prevents unauthenticated amplification attacks.
    const isInternalRequest = request.headers['x-ssr-request'] === 'true'
    if (!isInternalRequest || request.query?.includeTotal !== '1') return page

    const filterWhere = filterConditions.length ? `WHERE ${filterConditions.join(' AND ')}` : ''
    // Use only WHERE params (exclude cursor params)
    const cursorParamCount = cursor ? 2 : 0
    const whereParamCount = filterParams.length - cursorParamCount
    const countParams = filterParams.slice(0, whereParamCount)
    const { rows: counts } = await query(
      `SELECT count(*)::int AS total FROM published_businesses b ${filterWhere}`,
      countParams,
    )
    // count(*) بدون GROUP BY همیشه یک ردیف دارد.
    return { ...page, total: counts[0].total }
  })

  // شناسه در URL فقط slug است؛ شناسه عددی برای پنل/ادمین است.
  app.get('/:slug', async (request) => {
    const value = String(request.params.slug)

    if (!SLUG_PATTERN.test(value)) {
      throw new HttpError(400, 'نشانی کسب‌وکار معتبر نیست', { code: 'invalid_slug' })
    }

    const { rows } = await query(
      `SELECT ${DETAIL_COLUMNS}, b.created_at
         FROM published_businesses b
        WHERE b.slug = $1`,
      [value],
    )

    const row = rows[0]
    if (!row) {
      // نشانی قدیمی کسب‌وکار (slug در پنل ویرایش می‌شود) → نشانی فعلی برای ۳۰۱.
      const movedTo = await movedSlugPath('business', value)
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
}
