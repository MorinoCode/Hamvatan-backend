// دادهٔ آزمایشی سناریوی «جزئیات کسب‌وکار» در هارنس UI.
//
// دو کسب‌وکار منتشرشده درج می‌کند تا قالب صفحهٔ جزئیات `/businesses/:slug` در
// عرض‌های موبایل با دادهٔ واقعی سنجیده شود (بدون این fixture، دیتابیس تازه
// دایرکتوری خالی است و صفحهٔ جزئیات اصلاً باز نمی‌شود).
//
//   node --env-file-if-exists=.env scripts/ui-businesses.js seed <marker>
//   node --env-file-if-exists=.env scripts/ui-businesses.js clear <marker>
//
// seed یک JSON تک‌خطی چاپ می‌کند (آخرین خط خروجی) با فهرست ردیف‌های درج‌شده.

import { closePool, query } from '../src/db/pool.js'

const [command, marker] = process.argv.slice(2)

if (!marker) throw new Error('marker لازم است')

const slugBase = marker.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 70)
const COUNT = 2

async function seed() {
  const items = []

  try {
    for (let index = 0; index < COUNT; index += 1) {
      const slug = `${slugBase}-${index + 1}`
      const name = `کسب‌وکار آزمایشی ${marker} — ${index + 1}`

      const { rows } = await query(
        `INSERT INTO companies
           (slug, name, tagline, description, category_id, location_id,
            contact_email, contact_phone, website_url, is_published, published_at)
         SELECT $1, $2, $3, $4, c.id, l.id, $5, $6, $7, true,
                now() - make_interval(mins => $8)
           FROM business_categories c
           JOIN locations l ON l.slug = 'stockholm'
          WHERE c.slug = 'it'
         RETURNING id`,
        [
          slug,
          name,
          `معرفی کوتاه ${index + 1}`,
          'پاراگراف اول معرفی کسب‌وکار آزمایشی.\n\nپاراگراف دوم برای صفحهٔ جزئیات.',
          `business-${index + 1}-${slugBase}@example.test`,
          '070-000 00 00',
          'https://example.test',
          index,
        ],
      )

      if (!rows.length) {
        throw new Error('دستهٔ «it» یا شهر «stockholm» در دیتابیس نیست؛ اول `npm run db:setup` را اجرا کنید.')
      }
      items.push({ id: String(rows[0].id), slug, name })
    }
  } catch (error) {
    await clear()
    throw error
  }

  console.log(JSON.stringify({ marker, items }))
}

async function clear() {
  const { rowCount } = await query('DELETE FROM companies WHERE slug LIKE $1', [`${slugBase}%`])
  console.log(`✓ ${rowCount ?? 0} کسب‌وکار آزمایشی پاک شد`)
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
