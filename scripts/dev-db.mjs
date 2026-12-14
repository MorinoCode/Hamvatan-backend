// راه‌اندازی پایدار کلاستر PostgreSQL محلی برای توسعه.
//
//   npm run dev:db
//
// چرا این اسکریپت: اجرای دستی `postgres -D .pgtest/data -p 55432` در ترمینال
// یعنی دیتابیس فرزند همان شل است و با بسته‌شدن ترمینال می‌میرد؛ نتیجه‌اش همان
// خطای ECONNREFUSED 127.0.0.1:55432 در /api/auth/* است.
//
// قراردادها:
//   * پورت/کاربر/نام دیتابیس از DATABASE_URL در .env خوانده می‌شود.
//   * محل کلاستر از PGDATA (اگر ست شده باشد) وگرنه از مسیرهای متعارف پروژه.
//   * باینری‌ها از PG_BIN، سپس PATH و سپس نصب‌های متعارف PostgreSQL.
//
// رفتار (idempotent):
//   * اگر سرور روی همان پورت بالا و قابل‌اتصال باشد، فقط دوباره استفاده می‌شود.
//   * اگر postmaster.pid کهنه مانده باشد (پروسه مرده)، پاک می‌شود.
//   * سرور با pg_ctl بالا می‌آید (نه با postgres.exe). روی ویندوز، اجرای مستقیم
//     postgres.exe به‌صورت detached باعث می‌شود هر پروسه‌ی postgres کنسول مخصوص
//     خودش را بسازد و ویندوز برای هر کدام یک پنجره‌ی ترمینال باز کند؛ یک کلاستر
//     تازه ۸ پنجره باز می‌کرد. از طریق pg_ctl هیچ پنجره‌ای باز نمی‌شود.
//   * سرور detached و در گروه پروسه‌ی مستقل اجرا می‌شود تا با بسته‌شدن ترمینال
//     نمیرد؛ خروجی‌اش در فایل لاگ کنار داده‌ها می‌رود.
//
// برای توقف:  pg_ctl -D <PGDATA> -m fast stop
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const BACKEND_DIR = path.resolve(SCRIPT_DIR, '..')
const REPO_ROOT = path.resolve(BACKEND_DIR, '..')
const READY_TIMEOUT_MS = 20_000
const READY_POLL_MS = 300

function fail(message) {
  console.error(`[dev:db] ${message}`)
  process.exitCode = 1
  process.exit()
}

function log(message) {
  console.log(`[dev:db] ${message}`)
}

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) {
  fail('DATABASE_URL تعریف نشده است؛ آن را در backend/.env بگذارید (نمونه: .env.example).')
}

let target
try {
  const url = new URL(databaseUrl)
  target = {
    host: url.hostname || '127.0.0.1',
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username || ''),
    database: decodeURIComponent(url.pathname.replace(/^\//, '')),
  }
} catch {
  fail('DATABASE_URL قابل خواندن نیست.')
}
if (!target.database) fail('نام دیتابیس در DATABASE_URL نیامده است.')

// ---------------------------------------------------------------- محل داده‌ها
function clusterDataDir() {
  const candidates = [process.env.PGDATA, path.join(REPO_ROOT, '.pgtest', 'data'), path.join(REPO_ROOT, '.pgtest', 'dev-cluster'), path.join(BACKEND_DIR, 'pgdata')]
  const found = candidates
    .filter(Boolean)
    .map((dir) => path.resolve(dir))
    .find((dir) => existsSync(path.join(dir, 'PG_VERSION')))

  if (found) return found
  return fail(
    `هیچ کلاستری پیدا نشد. PGDATA را ست کنید یا یکی از این‌ها را بسازید:\n  ${candidates.filter(Boolean).join('\n  ')}`,
  )
}

// ------------------------------------------------------------- باینری‌ها
function isExecutable(file) {
  const result = spawnSync(file, ['--version'], { stdio: 'ignore', windowsHide: true })
  return !result.error && result.status === 0
}

function findBinary(name) {
  const fromEnv = process.env.PG_BIN ? path.join(process.env.PG_BIN, name) : null
  const fromPath = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], {
    encoding: 'utf8',
    windowsHide: true,
  })
  const pathHit = fromPath.status === 0 ? fromPath.stdout.split(/\r?\n/).find(Boolean)?.trim() : null

  const installDirs = []
  const windowsRoots = ['C:\\Program Files\\PostgreSQL', 'C:\\Program Files (x86)\\PostgreSQL']
  for (const root of windowsRoots) {
    if (!existsSync(root)) continue
    const versions = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => Number(b) - Number(a) || b.localeCompare(a))
    for (const version of versions) installDirs.push(path.join(root, version, 'bin'))
  }
  for (const root of ['/usr/lib/postgresql', '/opt/homebrew/opt', '/usr/local/opt']) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root)) installDirs.push(path.join(root, entry, 'bin'), path.join(root, entry))
  }

  const candidates = [fromEnv, pathHit, ...installDirs.map((dir) => path.join(dir, name))].filter(Boolean)
  for (const candidate of candidates) {
    const executable = process.platform === 'win32' && !candidate.endsWith('.exe') ? `${candidate}.exe` : candidate
    if (existsSync(executable) && isExecutable(executable)) return executable
  }

  return fail(
    `باینری ${name} پیدا نشد. PostgreSQL را نصب کنید یا مسیر پوشه‌ی bin را در PG_BIN بگذارید.`,
  )
}

// --------------------------------------------------------------- بررسی وضعیت
async function probe() {
  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 2_000,
  })
  try {
    client.on('error', () => {})
    await client.connect()
    await client.query('select 1')
    return { ok: true }
  } catch (error) {
    // سرور بالا هست ولی این دیتابیس ساخته نشده؛ خطای راه‌اندازی نیست.
    if (error.code === '3D000') return { ok: false, serverUp: true, error }
    return { ok: false, serverUp: false, error }
  } finally {
    await client.end().catch(() => {})
  }
}

function describeError(error) {
  if (!error) return 'نامشخص'
  return error.code ? `${error.code}: ${error.message}` : error.message
}

const dataDir = clusterDataDir()
const logPath = path.join(path.dirname(dataDir), 'dev-db.log')

const first = await probe()
if (first.ok) {
  log(`دیتابیس از قبل بالا است؛ دوباره استفاده می‌شود (${target.host}:${target.port}/${target.database}).`)
  process.exit(0)
}
if (first.serverUp) {
  fail(
    `سرور روی ${target.host}:${target.port} بالا است ولی دیتابیس «${target.database}» وجود ندارد.\n  npm run db:setup`,
  )
}

// postmaster.pid کهنه جلوی استارت را می‌گیرد؛ فقط اگر پروسه‌اش واقعاً مرده باشد پاک می‌شود.
const pidFile = path.join(dataDir, 'postmaster.pid')
if (existsSync(pidFile)) {
  const pid = Number(readFileSync(pidFile, 'utf8').split(/\r?\n/)[0])
  const alive = Number.isInteger(pid) && pid > 0 ? (() => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  })() : false

  if (alive) {
    log(`postmaster.pid به پروسه‌ی زنده ${pid} اشاره می‌کند؛ چند لحظه صبر می‌کنیم تا آماده شود…`)
  } else {
    rmSync(pidFile, { force: true })
    log('postmaster.pid کهنه (پروسه مرده) پاک شد.')
  }
}

// ------------------------------------------------------------------- استارت
const pgCtlBin = findBinary('pg_ctl')
log(`استارت کلاستر: ${dataDir} روی ${target.host}:${target.port}`)

// pg_ctl به‌جای postgres.exe: "-w" تا آماده‌شدن صبر می‌کند و "-l" خروجی سرور را
// داخل فایل لاگ می‌فرستد، پس هیچ کنسولی برای پروسه‌ها لازم نمی‌شود (ویندوز: بدون پنجره).
const child = spawn(
  pgCtlBin,
  [
    '-D', dataDir,
    '-l', logPath,
    '-o', `-p ${target.port} -c listen_addresses=${target.host}`,
    '-w', '-t', String(Math.round(READY_TIMEOUT_MS / 1000)),
    'start',
  ],
  {
    cwd: REPO_ROOT,
    // detached: سرور در گروه پروسه‌ی مستقل؛ با بسته‌شدن شلِ والد نمی‌میرد.
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env },
  },
)
child.unref()

let spawnError
child.on('error', (error) => {
  spawnError = error
})

const startedAt = Date.now()
while (Date.now() - startedAt < READY_TIMEOUT_MS) {
  await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS))
  if (spawnError) break
  const status = await probe()
  if (status.ok) {
    log(`آماده است: ${target.host}:${target.port}/${target.database} (pid=${child.pid}, log=${logPath})`)
    log('این سرور مستقل از ترمینال اجرا می‌شود؛ برای توقف: pg_ctl -D <PGDATA> -m fast stop')
    process.exit(0)
  }
}

const tail = existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split(/\r?\n/).slice(-15).join('\n') : ''
const lastStatus = await probe()
fail(
  `دیتابیس در ${READY_TIMEOUT_MS / 1000} ثانیه بالا نیامد (${describeError(spawnError ?? lastStatus.error)}).\nآخرین خطوط ${logPath}:\n${tail || '(خالی)'}`,
)
