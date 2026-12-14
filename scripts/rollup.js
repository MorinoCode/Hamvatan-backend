import { closePool, query } from '../src/db/pool.js'

// اجرای rollup برای یک روز یا چند روز گذشته. پیش‌فرض: دیروز (روز کامل).
const arg = process.argv[2]
const days = arg?.startsWith('--days=') ? Number(arg.slice('--days='.length)) : null
const target = !days && arg && /^\d{4}-\d{2}-\d{2}$/.test(arg) ? arg : null

if (arg && !days && !target) {
  console.error('استفاده: npm run db:rollup -- 2026-11-16 | npm run db:rollup -- --days=7')
  process.exit(1)
}

try {
  if (days) {
    if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error('تعداد روزها باید بین ۱ و ۹۰ باشد')
    for (let offset = days; offset >= 1; offset -= 1) {
      const { rows } = await query(
        `SELECT ($1::date - ($2::int * interval '1 day'))::date::text AS day`,
        [new Date().toISOString().slice(0, 10), offset],
      )
      await query('SELECT rollup_ad_stats($1::date)', [rows[0].day])
      console.log(`✓ rollup ${rows[0].day}`)
    }
  } else {
    const day = target ?? (await query("SELECT (now() - interval '1 day')::date::text AS day")).rows[0].day
    await query('SELECT rollup_ad_stats($1::date)', [day])
    console.log(`✓ rollup ${day}`)
  }
} finally {
  await closePool()
}
