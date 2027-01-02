import { query } from '../db/pool.js'
import { HttpError } from '../lib/httpError.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'

// داده‌ی نقشهٔ سایت (`/sitemap.xml` در سرور SSR).
//
// چرا endpoint جدا و نه صفحه‌بندی keyset: خزنده به فهرست *کامل* نشانی‌ها
// نیاز دارد و هر درخواست صفحه‌بندی یک رفت‌وبرگشت اضافه است. اینجا هر بخش با
// یک کوئری ایندکس‌شده فقط `slug` و تاریخ آخرین انتشار را می‌خواند؛ بدنهٔ کامل
// مطلب، متن معرفی یا اطلاعات تماس اصلاً از دیتابیس نمی‌آید.
//
// سقف ۵۰٬۰۰۰ نشانی در استاندارد sitemap است؛ یک ردیف بیشتر می‌خوانیم تا
// بدانیم خروجی بریده شده است یا نه (`truncated`).

const MAX_URLS_PER_SECTION = 45_000 // حاشیهٔ امن زیر سقف ۵۰٬۰۰۰ فایل

const SECTIONS = {
  news: {
    // `published_news` شرط انتشار/تاریخ را دارد.
    // `swedish` فقط وقتی true است که ترجمهٔ سوئدی «کامل» باشد: تیتر، خلاصه و
    // متن. نیمه‌ترجمه نسخهٔ /sv ایندکس‌شدنی ندارد، پس نقشه هم برایش نشانی دوم
    // نمی‌سازد — همان قاعدهٔ newsLocale در فرانت‌اند و toNewsItem در سریالایزر.
    sql: `
      SELECT slug, greatest(published_at, updated_at) AS published_at, cover_image_url,
             (nullif(btrim(title_sv), '') IS NOT NULL
              AND nullif(btrim(excerpt_sv), '') IS NOT NULL
              AND nullif(btrim(body_sv), '') IS NOT NULL) AS swedish
        FROM published_news
       ORDER BY greatest(published_at, updated_at) DESC, id DESC
       LIMIT $1
    `,
  },
  // آرشیو موضوعی خبر (`/news/category/<slug>`): فقط دستهٔ فعالی که خبر
  // منتشرشده دارد. دستهٔ خالی یک صفحهٔ نازک است و مثل `job-cities` در نقشه
  // نمی‌آید؛ `lastmod` تازه‌ترین خبر همان دسته است. منبع، دیتابیس است، نه فهرست
  // ثابت فرانت‌اند تا دستهٔ تازه منتظر دیپلوی نماند.
  'news-categories': {
    // `name_fa` هم می‌آید: همین بخش، تنها منبع مجاز آرشیوهای دسته در فرانت‌اند
    // است (برچسب صفحه هم از همین‌جا می‌آید، نه از فهرست ثابت).
    sql: `
      SELECT c.slug, c.name_fa AS name, max(p.published_at) AS published_at
        FROM news_categories c
        JOIN published_news p ON p.category_id = c.id
       WHERE c.is_active
       GROUP BY c.slug, c.name_fa
       ORDER BY max(p.published_at) DESC, c.slug
       LIMIT $1
    `,
  },
  jobs: {
    // `active_job_ads` شرط فعال/در بازه بودن را دارد.
    sql: `
      SELECT slug, greatest(published_at, updated_at) AS published_at
        FROM active_job_ads
       ORDER BY greatest(published_at, updated_at) DESC, id DESC
       LIMIT $1
    `,
  },
  // آرشیو دسته‌های فعال که حداقل یک آگهی/کسب‌وکار فعال دارند (`/jobs?category=<slug>` و مشابه).
  'job-categories': {
    sql: `
      SELECT c.slug, max(greatest(j.published_at, j.updated_at)) AS published_at
        FROM job_categories c
        JOIN active_job_ads j ON j.category_id = c.id
       WHERE c.is_active
       GROUP BY c.slug
       ORDER BY max(greatest(j.published_at, j.updated_at)) DESC, c.slug
       LIMIT $1
    `,
  },
  classifieds: {
    sql: `
      SELECT a.slug,
             greatest(a.published_at, a.updated_at) AS published_at,
             (
               SELECT cai.url
                 FROM classified_ad_images cai
                WHERE cai.ad_id = a.id
                ORDER BY cai.sort_order, cai.id
                LIMIT 1
             ) AS image_url
        FROM active_classified_ads a
       ORDER BY greatest(a.published_at, a.updated_at) DESC, a.id DESC
       LIMIT $1
    `,
  },
  'classified-categories': {
    sql: `
      SELECT c.slug, max(greatest(a.published_at, a.updated_at)) AS published_at
        FROM classified_categories c
        JOIN active_classified_ads a ON a.category_id = c.id
       WHERE c.is_active
       GROUP BY c.slug
       ORDER BY max(greatest(a.published_at, a.updated_at)) DESC, c.slug
       LIMIT $1
    `,
  },
  businesses: {
    // businesses بدون تاریخ انتشار هم منتشر می‌شوند؛ تهی بدون lastmod می‌ماند و انتها می‌آید.
    sql: `
      SELECT slug,
             CASE WHEN published_at IS NULL THEN NULL ELSE greatest(published_at, updated_at) END AS published_at,
             logo_url AS image_url
        FROM published_businesses
       ORDER BY CASE WHEN published_at IS NULL THEN NULL ELSE greatest(published_at, updated_at) END DESC NULLS LAST, id DESC
       LIMIT $1
    `,
  },
  'business-categories': {
    sql: `
      SELECT c.slug,
             max(CASE WHEN b.published_at IS NULL THEN NULL ELSE greatest(b.published_at, b.updated_at) END) AS published_at
        FROM business_categories c
        JOIN published_businesses b ON b.category_slug = c.slug
       WHERE c.is_active
       GROUP BY c.slug
       ORDER BY max(CASE WHEN b.published_at IS NULL THEN NULL ELSE greatest(b.published_at, b.updated_at) END) DESC NULLS LAST, c.slug
       LIMIT $1
    `,
  },
  // صفحه‌های دسته×شهر فقط برای ترکیب‌هایی که واقعاً محتوا دارند ساخته می‌شوند؛
  // slug دو بخشی با `/` جدا می‌شود و سمت origin به دو سگمنت کدگذاری می‌شود.
  'job-cities': {
    sql: `
      SELECT l.slug || '/' || c.slug AS slug, max(j.published_at) AS published_at
        FROM active_job_ads j
        JOIN job_categories c ON c.id = j.category_id
        JOIN locations l ON l.id = j.location_id
       GROUP BY l.slug, c.slug
       ORDER BY max(j.published_at) DESC, l.slug, c.slug
       LIMIT $1
    `,
  },
  'business-cities': {
    sql: `
      SELECT b.city_slug || '/' || b.category_slug AS slug, max(b.published_at) AS published_at
        FROM published_businesses b
       WHERE b.city_slug IS NOT NULL AND b.category_slug IS NOT NULL
       GROUP BY b.city_slug, b.category_slug
       ORDER BY max(b.published_at) DESC NULLS LAST, b.city_slug, b.category_slug
       LIMIT $1
    `,
  },
}

function isoOrNull(value) {
  // ستون‌های تاریخ این بخش timestamptz هستند؛ مقدار یا null است یا تاریخی معتبر.
  if (!value) return null
  return new Date(value).toISOString()
}

export async function sitemapRoutes(app) {
  const inFlight = new Map()

  // نقشهٔ سایت با تغییر محتوا عوض می‌شود ولی لحظه‌ای نیست؛ ۱۰ دقیقه کش لبه
  // کافی است و از هجوم خزنده‌ها به دیتابیس جلوگیری می‌کند. پاسخ‌های خطا
  // (مثل ۴۰۴ بخش ناشناخته یا ۵۰۰ دیتابیس) هرگز نباید عمومی کش شوند.
  app.addHook('onSend', async (_request, reply) => {
    if (reply.statusCode === 200) {
      reply.header('Cache-Control', 'public, max-age=600, stale-while-revalidate=3600')
    } else {
      reply.header('Cache-Control', 'no-store')
    }
  })

  app.get(
    '/:kind',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute', keyGenerator: ipRateLimitKey } } },
    async (request) => {
    const kind = String(request.params.kind)
    const section = SECTIONS[kind]
    if (!section) {
      throw new HttpError(404, 'نوع نقشهٔ سایت پشتیبانی نمی‌شود', { code: 'not_found' })
    }

    let pending = inFlight.get(kind)
    if (!pending) {
      pending = (async () => {
        const { rows } = await query(section.sql, [MAX_URLS_PER_SECTION + 1])
        const truncated = rows.length > MAX_URLS_PER_SECTION
        const page = truncated ? rows.slice(0, MAX_URLS_PER_SECTION) : rows

        return {
          kind,
          count: page.length,
          truncated,
          items: page
            .filter((row) => typeof row.slug === 'string' && row.slug)
            .map((row) => ({
              slug: row.slug,
              lastmod: isoOrNull(row.published_at),
              ...(kind === 'news'
                ? { swedish: row.swedish === true, image: row.cover_image_url ?? null }
                : {}),
              ...(kind === 'classifieds' || kind === 'businesses'
                ? { image: row.image_url ?? null }
                : {}),
              ...(kind === 'news-categories'
                ? { name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : null }
                : {}),
            })),
        }
      })().finally(() => {
        if (inFlight.get(kind) === pending) inFlight.delete(kind)
      })
      inFlight.set(kind, pending)
    }

    return pending
  })
}
