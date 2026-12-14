// دادهٔ ثابت رگرسیون بصری: سه خبر (دو با کاور مشترک) و یک بنر تبلیغاتی فعال
// روی جایگاه `news-top`.
//
// چرا ثابت و نه تصادفی؟ اسکرین‌شات baseline باید بین اجراها پیکسل‌به‌پیکسل یکی
// باشد؛ پس متن، تاریخ انتشار و نام فایل تصویرها همه deterministic‌اند. تاریخ‌ها
// عمداً در گذشتهٔ ثابت‌اند تا «۳ روز پیش» هر روز عوض نشود.
//
//   node --env-file-if-exists=.env scripts/ui-visual.js seed
//   node --env-file-if-exists=.env scripts/ui-visual.js clear
//
// تصویرها از `ui/fixtures/` کپی می‌شوند تا همان بایت‌ها در هر اجرا سرو شوند
// (نسخه‌های webp/avif را خود API در اولین درخواست می‌سازد).

import { copyFile, mkdir, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from '../src/config.js'
import { closePool, query } from '../src/db/pool.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const fixturesDir = path.join(root, 'ui', 'fixtures')
const uploadsDir = config.uploads.dir

// UUID ثابت تا پاک‌سازی و بازسازی هر دو ساده باشد؛ فرمت با الگوی مسیر سرو یکی است.
const COVER_ID = '11111111-1111-4111-8111-111111111111'
const BANNER_ID = '22222222-2222-4222-8222-222222222222'
const NEWS_PREFIX = 'ui-visual-news-'
const ADVERTISER_NAME = 'UI Visual Advertiser'
const CAMPAIGN_NAME = 'UI Visual Campaign'

const ARTICLES = [
  {
    slug: `${NEWS_PREFIX}1`,
    title: 'کاور لبه‌به‌لبهٔ کارت خبر — visualfixture',
    summary:
      'این خبر برای مقایسهٔ بصری کارت فهرست است: کاور ۱۶:۹، لبه‌به‌لبه و بدون حاشیهٔ کناری. visualfixture',
    image: true,
    publishedAt: '2025-01-05T09:00:00Z',
  },
  {
    slug: `${NEWS_PREFIX}2`,
    title: 'کارت دوم با کاور — visualfixture',
    summary: 'کارت دوم هم کاور دارد تا شبکهٔ سه‌ستونه با تصویر واقعی دیده شود. visualfixture',
    image: true,
    publishedAt: '2025-01-04T09:00:00Z',
  },
  {
    slug: `${NEWS_PREFIX}3`,
    title: 'کارت بدون کاور — visualfixture',
    summary: 'کارت سوم بدون تصویر است تا ترکیب کاوردار و بی‌کاور هم در baseline باشد. visualfixture',
    image: false,
    publishedAt: '2025-01-03T09:00:00Z',
  },
]

async function removeImageFiles(id) {
  const files = await readdir(uploadsDir).catch(() => [])
  for (const file of files) {
    if (file.startsWith(id)) await rm(path.join(uploadsDir, file), { force: true })
  }
}

async function writeImage(id, source) {
  await mkdir(uploadsDir, { recursive: true })
  await removeImageFiles(id) // نسخه‌های قدیمی هم پاک شوند تا تصویر تازه سرو شود
  await copyFile(path.join(fixturesDir, source), path.join(uploadsDir, `${id}.png`))
}

async function clear() {
  const removed = await query(
    `DELETE FROM news_articles WHERE slug LIKE $1 RETURNING id`,
    [`${NEWS_PREFIX}%`],
  )

  const creatives = await query(
    `DELETE FROM ad_creatives
      WHERE campaign_id IN (SELECT id FROM ad_campaigns WHERE name = $1)
      RETURNING id`,
    [CAMPAIGN_NAME],
  )

  await query(`DELETE FROM ad_campaigns WHERE name = $1`, [CAMPAIGN_NAME])
  await query(`DELETE FROM advertisers WHERE name = $1`, [ADVERTISER_NAME])

  await removeImageFiles(COVER_ID)
  await removeImageFiles(BANNER_ID)

  return { news: removed.rowCount ?? 0, creatives: creatives.rowCount ?? 0 }
}

async function seed() {
  // اجرای تکراری نباید ردیف/فایل تکراری بسازد.
  await clear()
  await writeImage(COVER_ID, 'cover.png')
  await writeImage(BANNER_ID, 'banner.png')

  const coverUrl = `/api/media/news/${COVER_ID}.png`
  for (const article of ARTICLES) {
    const { rows } = await query(
      `INSERT INTO news_articles
         (slug, category_id, title, summary, body, cover_image_url, image_alt,
          reading_time_minutes, status, published_at)
       SELECT $1, c.id, $2, $3, $4, $5, $6, 3, 'published', $7::timestamptz
         FROM news_categories c
        WHERE c.slug = 'economy'
       RETURNING id`,
      [
        article.slug,
        article.title,
        article.summary,
        'پاراگراف اول متن آزمایشی رگرسیون بصری.\n\nپاراگراف دوم.',
        article.image ? coverUrl : null,
        article.image ? 'کاور آزمایشی رگرسیون بصری' : null,
        article.publishedAt,
      ],
    )
    if (!rows.length) {
      throw new Error('دسته خبری «economy» در دیتابیس نیست؛ اول `npm run db:setup` را اجرا کنید.')
    }
  }

  const advertiser = await query(
    `INSERT INTO advertisers (name, contact_email, website_url)
     VALUES ($1, 'visual@example.test', 'https://example.test')
     RETURNING id`,
    [ADVERTISER_NAME],
  )

  const campaign = await query(
    `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at)
     VALUES ($1, $2, 'active', now() - interval '1 day', now() + interval '30 days')
     RETURNING id`,
    [advertiser.rows[0].id, CAMPAIGN_NAME],
  )

  const creative = await query(
    `INSERT INTO ad_creatives
       (campaign_id, type, title, sponsor, image_url, image_width, image_height,
        target_url, priority, is_active)
     VALUES ($1, 'banner', $2, $3, $4, 1200, 300, 'https://example.test/visual', 1000, true)
     RETURNING id`,
    [
      campaign.rows[0].id,
      'بنر آزمایشی رگرسیون بصری',
      'UI Visual AB',
      `/api/media/ads/${BANNER_ID}.png`,
    ],
  )

  const placement = await query(
    `INSERT INTO ad_creative_placements (creative_id, placement_id)
     SELECT $1, id FROM ad_placements WHERE code = 'news-top'`,
    [creative.rows[0].id],
  )
  if (!placement.rowCount) {
    throw new Error('جایگاه «news-top» در دیتابیس نیست؛ اول `npm run db:setup` را اجرا کنید.')
  }

  console.log(
    JSON.stringify({
      news: ARTICLES.map((article) => article.slug),
      coverUrl,
      bannerUrl: `/api/media/ads/${BANNER_ID}.png`,
      search: 'visualfixture',
    }),
  )
}

const [command] = process.argv.slice(2)

try {
  if (command === 'seed') await seed()
  else if (command === 'clear') {
    const removed = await clear()
    console.log(`✓ ${removed.news} خبر و ${removed.creatives} تبلیغ آزمایشی رگرسیون بصری پاک شد`)
  } else throw new Error('دستور باید seed یا clear باشد')
} catch (error) {
  console.error(`✗ ${error.message}`)
  process.exitCode = 1
} finally {
  await closePool()
}
