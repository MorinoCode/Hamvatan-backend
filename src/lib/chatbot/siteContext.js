import { config } from '../../config.js'
import { query } from '../../db/pool.js'

// تصویر لحظه‌ای از محتوای منتشرشدهٔ سایت برای پاسخ‌هایی مثل «آخرین خبرها چیست؟»
// یا «چند آگهی کاری دارید؟». فقط ویوهای عمومی خوانده می‌شوند؛ هیچ داده‌ی
// بازبینی/کاربر/تماس برنمی‌گردد.
//
// کش کوتاه (پیش‌فرض ۶۰ ثانیه) از هجوم کوئری با هر پیام جلوگیری می‌کند و درخواست
// هم‌زمان از یک Promise مشترک استفاده می‌کند. خطای دیتابیس چت را نمی‌شکند؛
// پاسخ بدون بخش زنده ارسال می‌شود.

const EMPTY_SNAPSHOT = {
  counts: null,
  latestNews: [],
}

let cached = { at: 0, value: null }
let pending = null

async function loadSnapshot() {
  try {
    const [counts, news] = await Promise.all([
      query(
        `SELECT (SELECT count(*) FROM published_news)::int AS news,
                (SELECT count(*) FROM active_job_ads)::int AS jobs,
                (SELECT count(*) FROM active_classified_ads)::int AS classifieds,
                (SELECT count(*) FROM published_businesses)::int AS businesses`,
      ),
      query(
        `SELECT title, slug
           FROM published_news
          ORDER BY published_at DESC NULLS LAST, id DESC
          LIMIT 3`,
      ),
    ])

    // aggregate بدون GROUP BY همیشه یک ردیف با count(*) غیر-null برمی‌گرداند.
    const row = counts.rows[0]
    return {
      counts: {
        news: Number(row.news),
        jobs: Number(row.jobs),
        classifieds: Number(row.classifieds),
        businesses: Number(row.businesses),
      },
      latestNews: news.rows
        .filter((item) => typeof item.title === 'string' && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(item.slug))
        .map((item) => ({ title: item.title, slug: item.slug })),
    }
  } catch {
    return EMPTY_SNAPSHOT
  }
}

export async function readSiteSnapshot() {
  if (cached.value && Date.now() - cached.at < config.chat.snapshotCacheMs) return cached.value

  if (!pending) {
    pending = loadSnapshot()
      .then((snapshot) => {
        // فقط پاسخ موفق کش می‌شود تا خطای موقت دیتابیس تا ۶۰ ثانیه گیر نکند.
        if (snapshot.counts) cached = { at: Date.now(), value: snapshot }
        return snapshot
      })
      .finally(() => {
        pending = null
      })
  }

  return pending
}
