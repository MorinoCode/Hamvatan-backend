// اجرای مجموعه تست روی یک کلاستر PostgreSQL اختصاصیِ تست.
//
//   node scripts/with-test-db.mjs -- node --test test/*.test.mjs
//
// چرا: تست‌ها نباید به کلاستر توسعه (۵۵۴۳۲) وابسته باشند و نباید اجرایشان
// نیاز به `npm run dev:db` یا اشغال پورت ۳۰۰۰ داشته باشد. این اسکریپت:
//   ۱) یک کلاستر جدا در `.pgtest/test-data` روی پورت TEST_DB_PORT (پیش‌فرض ۵۵۴۳۳)
//      می‌سازد (initdb یک‌بار) و اگر خاموش باشد با pg_ctl بالا می‌آورد.
//   ۲) دیتابیس `tillsamans_test` را از صفر می‌سازد و db-setup را روی آن اجرا می‌کند
//      تا هر اجرا با وضعیت تمیز و قطعی شروع شود.
//   ۳) دستور تست را با DATABASE_URL همان دیتابیس اجرا می‌کند و کد خروجش را
//      بدون تغییر برمی‌گرداند.
//
// کلاستر تست بعد از اجرا روشن می‌ماند تا اجراهای بعدی سریع باشند؛ توقف دستی:
//   pg_ctl -D .pgtest/test-data -m fast stop
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const BACKEND_DIR = path.resolve(SCRIPT_DIR, '..')
const REPO_ROOT = path.resolve(BACKEND_DIR, '..')
const DATA_DIR = path.join(REPO_ROOT, '.pgtest', 'test-data')
const LOG_PATH = path.join(REPO_ROOT, '.pgtest', 'test-db.log')
const PORT = Number(process.env.TEST_DB_PORT || 55433)
// TEST_DB_NAME: lets parallel runs use separate databases on the same cluster.
const DB_NAME = process.env.TEST_DB_NAME || 'tillsamans_test'
if (!/^[a-z_][a-z0-9_]{0,62}$/.test(DB_NAME)) {
  console.error(`[test-db] invalid TEST_DB_NAME: ${DB_NAME}`)
  process.exit(1)
}
const DB_USER = process.env.TEST_DB_USER || 'tills'
const HOST = '127.0.0.1'
const READY_TIMEOUT_MS = 60_000

function fail(message) {
  console.error(`[test-db] ${message}`)
  process.exit(1)
}

function log(message) {
  console.log(`[test-db] ${message}`)
}

function isExecutable(file) {
  const result = spawnSync(file, ['--version'], { stdio: 'ignore', windowsHide: true })
  return !result.error && result.status === 0
}

function findBinary(name) {
  if (process.env.PG_BIN) {
    const direct = path.join(process.env.PG_BIN, `${name}.exe`)
    if (existsSync(direct) && isExecutable(direct)) return direct
  }
  const roots = ['C:\\Program Files\\PostgreSQL', 'C:\\Program Files (x86)\\PostgreSQL']
  const candidates = []
  for (const root of roots) {
    if (!existsSync(root)) continue
    for (const version of readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => Number(b) - Number(a))) {
      candidates.push(path.join(root, version, 'bin', `${name}.exe`))
    }
  }
  candidates.push(name)
  for (const candidate of candidates) {
    if (existsSync(candidate) && isExecutable(candidate)) return candidate
  }
  return fail(`باینری ${name} پیدا نشد؛ PG_BIN را ست کنید.`)
}

const url = `postgres://${DB_USER}@${HOST}:${PORT}/${DB_NAME}`
const adminUrl = `postgres://${DB_USER}@${HOST}:${PORT}/postgres`

// آماده‌بودن «سرور» را روی دیتابیس postgres می‌سنجیم؛ دیتابیس تست هنوز ساخته نشده است.
async function serverUp() {
  const client = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 5000 })
  client.on('error', () => {})
  try {
    await client.connect()
    await client.query('select 1')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => {})
  }
}

async function waitUntilReady() {
  const startedAt = Date.now()
  while (Date.now() - startedAt < READY_TIMEOUT_MS) {
    if (await serverUp()) return true
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  return false
}

if (!existsSync(path.join(DATA_DIR, 'PG_VERSION'))) {
  mkdirSync(path.dirname(DATA_DIR), { recursive: true })
  log(`initdb در ${DATA_DIR}`)
  const init = spawnSync(
    findBinary('initdb'),
    ['-D', DATA_DIR, '-U', DB_USER, '--auth=trust', '--no-locale', '-E', 'UTF8'],
    { stdio: 'inherit', windowsHide: true },
  )
  if (init.status !== 0) fail('initdb شکست خورد')
}

if (!(await serverUp())) {
  const control = spawnSync(
    findBinary('pg_ctl'),
    [
      '-D',
      DATA_DIR,
      '-l',
      LOG_PATH,
      '-o',
      `-p ${PORT} -c listen_addresses=${HOST} -c fsync=off -c synchronous_commit=off -c full_page_writes=off`,
      '-w',
      '-t',
      '90',
      'start',
    ],
    { stdio: 'ignore', windowsHide: true },
  )
  if (control.status !== 0) fail('pg_ctl نتوانست کلاستر تست را بالا بیاورد')
}

if (!(await waitUntilReady())) fail(`کلاستر تست روی ${HOST}:${PORT} آماده نشد`)

// دیتابیس تست هر بار از صفر ساخته می‌شود تا اجرا به داده‌ی اجرای قبلی وابسته نباشد.
const admin = new pg.Client({ connectionString: adminUrl })
admin.on('error', () => {})
await admin.connect()
await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`)
await admin.query(`CREATE DATABASE ${DB_NAME}`)
await admin.end()

const testUploadsDir = path.join(REPO_ROOT, '.pgtest', 'uploads')
mkdirSync(testUploadsDir, { recursive: true })
const env = {
  ...process.env,
  DATABASE_URL: url,
  NODE_ENV: process.env.NODE_ENV || 'test',
  UPLOAD_DIR: process.env.UPLOAD_DIR || testUploadsDir,
}
const setup = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/db-setup.js'], {
  cwd: BACKEND_DIR,
  env,
  stdio: 'inherit',
  windowsHide: true,
  timeout: 180_000,
})
if (setup.status !== 0) fail('db-setup روی دیتابیس تست شکست خورد')

const separator = process.argv.indexOf('--')
const command = separator === -1 ? process.argv.slice(2) : process.argv.slice(separator + 1)
if (command.length === 0) fail('دستوری برای اجرا داده نشد')

const child = spawn(command.join(' '), {
  cwd: BACKEND_DIR,
  env,
  stdio: 'inherit',
  shell: true,
  windowsHide: true,
})
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 1)
})
