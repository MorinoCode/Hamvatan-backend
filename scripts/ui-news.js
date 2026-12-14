// داده‌ی آزمایشی سناریوی «فهرست اخبار» در هارنس UI.
//
// ۲۱ خبر منتشرشده (بدون تصویر) درج می‌کند تا صفحه‌بندی پیش‌فرض ۲۰تایی صفحه
// /news با داده واقعی دیتابیس سنجیده شود؛ قدیمی‌ترین خبر باید در صفحه دوم بیاید.
//
//   node --env-file-if-exists=.env scripts/ui-news.js seed <marker>
//   node --env-file-if-exists=.env scripts/ui-news.js clear <marker>
//
// seed یک JSON تک‌خطی چاپ می‌کند (آخرین خط خروجی) با فهرست خبرهای جدیدترین‌اول.

import { closePool, query } from '../src/db/pool.js'

const [command, marker] = process.argv.slice(2)

if (!marker) throw new Error('marker لازم است')

const slugBase = marker.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 70)
// اندازهٔ صفحهٔ پیش‌فرض فهرست‌ها ۲۰ است (shared/listUrlState)؛ یک ردیف بیشتر
// تا «بعدی» واقعاً صفحهٔ دومی داشته باشد.
const COUNT = 21

async function seed() {
  const items = []

  try {
    for (let index = 0; index < COUNT; index += 1) {
      const slug = `${slugBase}-${String(index + 1).padStart(2, '0')}`
      const title = `خبر آزمایشی ${marker} — ${index + 1}`

      // هر خبر یک دقیقه قدیمی‌تر از قبلی است تا ترتیب صفحه‌بندی قطعی باشد.
      const { rows } = await query(
        `INSERT INTO news_articles
           (slug, category_id, title, summary, body, reading_time_minutes, status, published_at)
         SELECT $1, c.id, $2, $3, $4, 2, 'published', now() - make_interval(mins => $5)
           FROM news_categories c
          WHERE c.slug = 'economy'
         RETURNING id`,
        [
          slug,
          title,
          `خلاصه آزمایشی ${index + 1} برای فهرست اخبار.`,
          'پاراگراف اول متن آزمایشی.\n\nپاراگراف دوم برای اطمینان از رندر بدنه خبر.',
          index,
        ],
      )

      if (!rows.length) {
        throw new Error('دسته خبری «economy» در دیتابیس نیست؛ اول `npm run db:setup` را اجرا کنید.')
      }
      items.push({ id: String(rows[0].id), slug, title })
    }
  } catch (error) {
    // اگر درج نیمه‌کاره ماند، ردیف‌های یتیم نمانند.
    await clear()
    throw error
  }

  console.log(JSON.stringify({ marker, items }))
}

async function clear() {
  const { rowCount } = await query('DELETE FROM news_articles WHERE slug LIKE $1', [`${slugBase}%`])
  console.log(`✓ ${rowCount ?? 0} خبر آزمایشی فهرست اخبار پاک شد`)
}

try {
  if (command === 'seed') await seed()
  else if (command === 'clear') await clear()
  else throw new Error('دستور باید seed یا clear باشد')
} catch (error) {
  console.error(`✗ ${error.message}`)
  process.exitCode = 1
} finally {
  await closePool()
}
