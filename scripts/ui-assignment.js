// داده‌ی آزمایشی سناریوی «واگذاری عادلانه» در هارنس UI.
// مستقیم در DB می‌نویسد تا سقف نرخ مسیر عمومی و سقف ظرفیت واگذاری، خودِ
// آزمون را نشکند؛ همه‌ی ردیف‌ها با advertiser_name = marker علامت می‌خورند و
// در finally هارنس پاک می‌شوند.
//
//   node --env-file-if-exists=.env scripts/ui-assignment.js seed <marker> <count> [assigneeId]
//   node --env-file-if-exists=.env scripts/ui-assignment.js clear <marker>
//
// seed یک آرایه JSON از { id, title } چاپ می‌کند (آخرین خط خروجی).

import { closePool, query } from '../src/db/pool.js'

const [command, marker, countArg, assigneeArg] = process.argv.slice(2)

if (!marker) throw new Error('marker لازم است')

const assigneeId = assigneeArg && /^\d{1,18}$/.test(assigneeArg) ? assigneeArg : null
const emailSlug = marker.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 80)
const stamp = Date.now().toString(36)

async function seed() {
  const count = Number.parseInt(countArg ?? '', 10)
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    throw new Error('count باید عددی بین ۱ تا ۱۰۰ باشد')
  }

  const applied = []
  for (let index = 1; index <= count; index += 1) {
    const title = `${marker} — ${stamp}-${index}`
    const { rows } = await query(
      `INSERT INTO ad_requests
         (advertiser_name, contact_name, contact_email, placement_code, type,
          title, target_url, assigned_to, status)
       VALUES ($1, 'UI Reviewer', $2, 'article-bottom', 'text_link',
               $3, $4, $5, 'pending')
       RETURNING id, title`,
      [
        marker,
        `ui-assign-${emailSlug}-${stamp}-${index}@example.test`,
        title,
        `https://example.test/ui-assignment/${emailSlug}/${stamp}-${index}`,
        assigneeId,
      ],
    )
    applied.push({ id: String(rows[0].id), title: rows[0].title })
  }

  console.log(JSON.stringify(applied))
}

async function clear() {
  // audit حذف نمی‌شود: زنجیره‌ی hash فقط با append سالم می‌ماند و ردیف‌های
  // آزمایشی با retention دوره‌ای پاک می‌شوند.
  const { rowCount } = await query('DELETE FROM ad_requests WHERE advertiser_name = $1', [marker])
  console.log(`✓ ${rowCount ?? 0} درخواست آزمایشی واگذاری پاک شد`)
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
