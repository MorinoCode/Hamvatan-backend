import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { closePool, pool } from '../src/db/pool.js'
import { runMigrations } from './migrate.js'

// راه‌اندازی اولیه دیتابیس: schema → auth → businesses → ad-requests → seed → placements.
// همه فایل‌های بعد از schema idempotent هستند (CREATE IF NOT EXISTS /
// DO ... duplicate_object) و روی دیتابیس‌های موجود فقط چیزهای تازه را اضافه می‌کنند.
// placements.sql بعد از seed اجرا می‌شود چون ردیف‌های جایگاه را همان seed می‌سازد.

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function applySql(file) {
  const sql = await readFile(path.join(projectRoot, 'db', file), 'utf8')
  await pool.query(sql)
  console.log(`✓ ${file} اجرا شد`)
}

const { rows } = await pool.query(
  `SELECT to_regclass('public.news_articles') AS core, to_regclass('public.users') AS auth`,
)
const state = rows[0]

if (!state.core) await applySql('schema.sql')
else console.log('• schema.sql قبلاً اجرا شده است')

if (!state.auth) await applySql('auth.sql')
else console.log('• auth.sql قبلاً اجرا شده است')

await applySql('businesses.sql')

await applySql('ad-requests.sql')

await applySql('seed.sql')

await applySql('placements.sql')

await runMigrations()

await closePool()
console.log('دیتابیس آماده است.')
