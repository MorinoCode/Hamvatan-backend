// داده‌ی آزمایشی سناریوی «فهرست آگهی‌های کاری» در هارنس UI.
//
// ۲۱ آگهی کاری منتشرشده درج می‌کند تا صفحه‌بندی پیش‌فرض ۲۰تایی صفحه /jobs با
// داده واقعی دیتابیس سنجیده شود؛ قدیمی‌ترین آگهی باید در صفحه دوم بیاید.
//
//   node --env-file-if-exists=.env scripts/ui-jobs.js seed <marker>
//   node --env-file-if-exists=.env scripts/ui-jobs.js clear <marker>
//
// seed یک JSON تک‌خطی چاپ می‌کند (آخرین خط خروجی) با فهرست آگهی‌های جدیدترین‌اول.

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
      const title = `آگهی کاری آزمایشی ${marker} — ${index + 1}`

      // هر آگهی یک دقیقه قدیمی‌تر از قبلی است تا ترتیب صفحه‌بندی قطعی باشد.
      const { rows } = await query(
        `INSERT INTO job_ads
           (slug, category_id, location_id, title, description, employment_type,
            company_name, contact_email, status, published_at)
         SELECT $1, c.id, l.id, $2, $3, 'full_time', $4, $5, 'active',
                now() - make_interval(mins => $6)
           FROM job_categories c
           JOIN locations l ON l.slug = 'stockholm'
          WHERE c.slug = 'it'
         RETURNING id`,
        [
          slug,
          title,
          'پاراگراف اول توضیحات آگهی.\n\nپاراگراف دوم برای صفحه جزئیات آگهی.',
          `شرکت آزمایشی ${marker}`,
          `jobs-${index + 1}-${slugBase}@example.test`,
          index,
        ],
      )

      if (!rows.length) {
        throw new Error('دسته «it» یا شهر «stockholm» در دیتابیس نیست؛ اول `npm run db:setup` را اجرا کنید.')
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
  const { rowCount } = await query('DELETE FROM job_ads WHERE slug LIKE $1', [`${slugBase}%`])
  // آگهی‌های فرم عمومی با اسلاگ تصادفی ثبت می‌شوند؛ با ایمیل تماسِ سناریو پاک می‌شوند.
  const { rowCount: submitted } = await query(
    "DELETE FROM job_ads WHERE contact_email LIKE 'ui-jobreq-%@example.test'",
  )
  console.log(`✓ ${(rowCount ?? 0) + (submitted ?? 0)} آگهی آزمایشی فهرست کاریابی پاک شد`)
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
