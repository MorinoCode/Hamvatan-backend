import { spawnSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import pg from 'pg'
import { config } from '../src/config.js'
import { decryptBuffer, postgresEnv, sha256 } from '../src/lib/backup.js'
import { redactDatabaseUrl, redactSecrets } from '../src/lib/secrets.js'

// تمرین بازیابی:
//   npm run db:restore-drill                 → dump تازه از دیتابیس جاری
//   npm run db:restore-drill -- --from=...   → همان فایل پشتیبانی که نگه می‌دارید
//
// در حالت --from، اگر کنار dump یک manifest و .sha256 باشد هش بررسی می‌شود و
// فایل رمزشده با BACKUP_ENCRYPTION_KEY_FILE رمزگشایی می‌شود. دیتابیس مقصد
// همیشه در finally حذف می‌شود؛ دیتابیس مبدأ فقط خوانده می‌شود.
// رمز اتصال در argv نمی‌رود (PGPASSWORD/…) و همه پیام‌های خطا ماسک می‌شوند.

const fromArg = process.argv.find((arg) => arg.startsWith('--from='))?.split('=').slice(1).join('=')

const sourceUrl = new URL(config.databaseUrl)
const sourceDb = decodeURIComponent(sourceUrl.pathname.replace(/^\//, ''))
const drillDb = `${sourceDb}_restore_drill_${Date.now()}`

if (!/^[a-zA-Z0-9_]+$/.test(drillDb)) throw new Error('نام دیتابیس موقت معتبر نیست')

const adminUrl = new URL(sourceUrl)
adminUrl.pathname = '/postgres'
const drillUrl = new URL(sourceUrl)
drillUrl.pathname = `/${drillDb}`

const admin = new pg.Client({ connectionString: adminUrl.toString() })
const dir = await mkdtemp(path.join(tmpdir(), 'tillsamans-restore-'))
let dumpFile = path.join(dir, 'backup.dump')
let created = false

function run(command, args, env) {
  const result = spawnSync(command, args, { encoding: 'utf8', env, maxBuffer: 20 * 1024 * 1024 })
  if (result.error) throw new Error(`${command} در دسترس نیست: ${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(
      `${command} با کد ${result.status} شکست خورد: ${redactSecrets(result.stderr || '').slice(0, 800)}`,
    )
  }
  return result
}

async function prepareDumpFromBackup(sourcePath) {
  const stored = await readFile(sourcePath)
  const base = sourcePath.replace(/\.dump(\.enc)?$/, '')
  const manifestPath = `${base}.json`
  const sidecarPath = `${sourcePath}.sha256`

  let manifest = null
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch {
    console.log('! manifest کنار فایل پشتیبان نیست؛ فقط هش کنار فایل (اگر باشد) بررسی می‌شود.')
  }

  const expected =
    manifest?.sha256 ??
    (await readFile(sidecarPath, 'utf8').catch(() => '')).trim().split(/\s+/)[0] ??
    ''
  if (expected && sha256(stored) !== expected) {
    throw new Error('هش فایل پشتیبان با manifest/checksum نمی‌خواند؛ فایل تغییر کرده یا ناقص است')
  }
  if (!expected) {
    throw new Error('برای بازیابی از فایل، manifest یا فایل .sha256 لازم است تا سلامت پشتیبان ثابت شود')
  }

  const requireEncrypted =
    (config.isProduction && process.env.BACKUP_ALLOW_PLAINTEXT !== '1') ||
    Boolean(process.env.BACKUP_ENCRYPTION_KEY_FILE) ||
    Boolean(manifest?.encrypted)

  if (!sourcePath.endsWith('.enc')) {
    if (requireEncrypted) {
      throw new Error('پشتیبان رمزنشده در این محیط یا طبق manifest قابل بازیابی نیست')
    }
    return stored
  }

  const keyFile = process.env.BACKUP_ENCRYPTION_KEY_FILE
  if (!keyFile) {
    throw new Error('پشتیبان رمز شده است؛ BACKUP_ENCRYPTION_KEY_FILE را تنظیم کنید')
  }
  if (!manifest?.encryption) {
    throw new Error('manifest اطلاعات رمزنگاری را ندارد؛ بازیابی ممکن نیست')
  }

  const passphrase = (await readFile(keyFile, 'utf8')).replace(/\r?\n$/, '')
  return decryptBuffer({ ...manifest.encryption, data: stored }, passphrase)
}

try {
  // اول هش/رمز فایل را بررسی می‌کنیم؛ پشتیبان خراب نباید حتی یک دیتابیس موقت بسازد.
  if (fromArg) {
    const sourcePath = path.resolve(fromArg)
    const plain = await prepareDumpFromBackup(sourcePath)
    await writeFile(dumpFile, plain, { mode: 0o600 })
    await chmod(dumpFile, 0o600).catch(() => {})
    console.log(`✓ پشتیبان ${path.basename(sourcePath)} با هش تأیید و (در صورت نیاز) رمزگشایی شد`)
  }

  await admin.connect()
  await admin.query(`CREATE DATABASE "${drillDb}"`)
  created = true
  console.log(`▶ دیتابیس موقت: ${drillDb}`)

  if (!fromArg) {
    run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--file', dumpFile], postgresEnv(config.databaseUrl))
    await chmod(dumpFile, 0o600).catch(() => {})
    console.log('✓ dump کامل گرفته شد')
  }

  const restoreEnv = { ...postgresEnv(config.databaseUrl), PGDATABASE: drillDb }
  run(
    'pg_restore',
    ['--no-owner', '--no-privileges', '--exit-on-error', '--dbname', drillDb, dumpFile],
    restoreEnv,
  )
  console.log('✓ dump در دیتابیس موقت بازیابی شد')

  const check = new pg.Client({ connectionString: drillUrl.toString() })
  await check.connect()
  try {
    for (const table of ['schema_migrations', 'users', 'ad_requests', 'ad_creatives', 'ad_campaigns']) {
      const { rows } = await check.query(`SELECT count(*)::int AS count FROM ${table}`)
      console.log(`✓ ${table}: ${rows[0].count} ردیف`)
    }
    const { rows: migrations } = await check.query('SELECT count(*)::int AS count FROM schema_migrations')
    if (!migrations[0].count) throw new Error('نسخه بازیابی‌شده هیچ migration ثبت‌شده‌ای ندارد')
  } finally {
    await check.end()
  }
} catch (error) {
  console.error(`✗ تمرین بازیابی شکست خورد: ${redactDatabaseUrl(redactSecrets(error.message))}`)
  process.exitCode = 1
} finally {
  if (created) {
    await admin
      .query(`DROP DATABASE IF EXISTS "${drillDb}" WITH (FORCE)`)
      .then(() => console.log(`✓ دیتابیس موقت ${drillDb} حذف شد`))
      .catch((error) => console.error(`! حذف دیتابیس موقت شکست خورد: ${redactSecrets(error.message)}`))
  }
  await admin.end().catch(() => {})
  await rm(dir, { recursive: true, force: true })
}
