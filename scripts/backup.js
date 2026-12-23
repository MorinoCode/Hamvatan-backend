// پشتیبان‌گیری امن دیتابیس: dump قابل بازیابی + هش + رمزنگاری اختیاری + نگهداشت.
//
//   cd backend
//   npm run db:backup
//   npm run db:backup -- --out=D:/backups --retention-days=30 --min-keep=5
//
// متغیرها:
//   BACKUP_DIR                    مقصد (پیش‌فرض backend/backups؛ gitignore شده)
//   BACKUP_RETENTION_DAYS         حذف نسخه‌های قدیمی‌تر (پیش‌فرض ۱۴)
//   BACKUP_MIN_KEEP               حداقل نسخه‌ای که هرگز حذف نمی‌شود (پیش‌فرض ۳)
//   BACKUP_ENCRYPTION_KEY_FILE    فایل عبارت عبور (AES-256-GCM + scrypt)
//   BACKUP_ALLOW_PLAINTEXT=1      اجازه پشتیبان بدون رمز در production
//
// نکته امنیتی: رمز دیتابیس در argv قرار نمی‌گیرد؛ pg_dump با PGPASSWORD/PGHOST/…
// اجرا می‌شود تا `ps` برای کاربران دیگر آن را نشان ندهد. خود URL هرگز چاپ نمی‌شود.

import { spawnSync } from 'node:child_process'
import { chmod, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from '../src/config.js'
import {
  backupBaseName,
  encryptBuffer,
  postgresEnv,
  selectExpiredBackups,
  sha256,
} from '../src/lib/backup.js'
import { listStoredUploads } from '../src/lib/uploads.js'
import { redactDatabaseUrl, redactSecrets } from '../src/lib/secrets.js'
import { APP_VERSION } from '../src/lib/version.js'

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function option(name, fallback) {
  const raw = process.argv.slice(2).find((arg) => arg.startsWith(`--${name}=`))
  return raw ? raw.split('=').slice(1).join('=') : fallback
}

function positiveInt(name, value) {
  const parsed = Number.parseInt(value ?? '', 10)
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} باید عدد صحیح نامنفی باشد`)
  }
  return parsed
}

const outDir = path.resolve(option('out', process.env.BACKUP_DIR ?? path.join(backendDir, 'backups')))
const retentionDays = positiveInt('BACKUP_RETENTION_DAYS', option('retention-days', process.env.BACKUP_RETENTION_DAYS ?? '14'))
const minKeep = positiveInt('BACKUP_MIN_KEEP', option('min-keep', process.env.BACKUP_MIN_KEEP ?? '3'))
const prune = !process.argv.includes('--no-prune')

const keyFile = process.env.BACKUP_ENCRYPTION_KEY_FILE
if (config.isProduction && !keyFile && process.env.BACKUP_ALLOW_PLAINTEXT !== '1') {
  throw new Error(
    'در production پشتیبان بدون رمز ساخته نمی‌شود. BACKUP_ENCRYPTION_KEY_FILE را بدهید ' +
      'یا اگر سیاست شما رسماً پشتیبان رمزنشده را مجاز می‌داند، BACKUP_ALLOW_PLAINTEXT=1 بگذارید.',
  )
}

function run(command, args, env) {
  const result = spawnSync(command, args, { encoding: 'utf8', env, maxBuffer: 20 * 1024 * 1024 })
  if (result.error) throw new Error(`${command} در دسترس نیست: ${result.error.message}`)
  if (result.status !== 0) {
    // stderr ممکن است URL اتصال را در پیام خطا تکرار کند؛ قبل از نمایش پاک می‌شود.
    throw new Error(`${command} با کد ${result.status} شکست خورد: ${redactSecrets(result.stderr || '').slice(0, 800)}`)
  }
  return result
}

async function chmodSafe(file, mode) {
  try {
    await chmod(file, mode)
  } catch {
    // ویندوز مجوز POSIX را کامل پشتیبانی نمی‌کند؛ این شکست نباید پشتیبان را متوقف کند.
  }
}

async function pruneOldBackups() {
  if (!prune) {
    console.log('• نگهداشت پشتیبان‌های قدیمی رد شد (--no-prune).')
    return []
  }

  const names = await readdir(outDir)
  const primary = names.filter((name) => name.startsWith('tillsamans-') && (name.endsWith('.dump') || name.endsWith('.dump.enc')))
  const entries = []
  for (const name of primary) {
    const info = await stat(path.join(outDir, name))
    entries.push({ base: name.replace(/\.dump(\.enc)?$/, ''), mtimeMs: info.mtimeMs })
  }

  const expired = selectExpiredBackups(entries, { retentionDays, minKeep })
  for (const base of expired) {
    for (const name of names.filter((candidate) => candidate.startsWith(`${base}.`))) {
      await unlink(path.join(outDir, name))
    }
  }
  if (expired.length) console.log(`✓ ${expired.length} نسخه قدیمی‌تر از ${retentionDays} روز حذف شد.`)
  return expired
}

// تصاویر آپلودی بخشی از داده‌ی کاربرند؛ پشتیبان فقط-دیتابیس یعنی از دست رفتن
// آن‌ها در بازیابی. آرشیو با tar ساخته می‌شود (روی لینوکس و Git Bash ویندوز
// موجود است) و مثل dump هش و رمزنگاری می‌شود.
async function backupUploads({ base, keyFile }) {
  const uploadsDir = config.uploads.dir
  const files = await listStoredUploads(uploadsDir)
  if (files.length === 0) {
    console.log('• پوشه آپلود خالی است؛ آرشیوی ساخته نشد.')
    return null
  }

  const rawPath = path.join(outDir, `${base}.uploads.tar.gz`)
  // در ویندوز، tar مسیر مطلق ویندوزی (D:\…) را «میزبان راه دور» تفسیر می‌کند؛
  // پس با cwd داخل پوشه آپلود و نام فایل نسبی کار می‌کنیم و بعد جابه‌جا می‌کنیم.
  // آرشیو موقت در همان پوشه‌ی مقصد ساخته می‌شود (نه داخل پوشه‌ی آپلود) تا tar
  // فایلی را که خودش می‌نویسد نخواند؛ مسیر هم نسبی است تا در ویندوز با «میزبان
  // راه دور» اشتباه نشود.
  const relativeUploads = path.relative(outDir, uploadsDir)
  if (path.isAbsolute(relativeUploads)) {
    throw new Error('پوشه‌ی آپلود و BACKUP_DIR روی دو درایو مختلف‌اند؛ tar نمی‌تواند آرشیو بسازد.')
  }

  const tempName = `${base}.uploads.tar.gz.part`
  const tempPath = path.join(outDir, tempName)
  await unlink(tempPath).catch(() => {})

  const tarResult = spawnSync('tar', ['-czf', tempName, '-C', relativeUploads || '.', '.'], {
    cwd: outDir,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  })
  if (tarResult.error || tarResult.status !== 0) {
    await unlink(tempPath).catch(() => {})
    if (tarResult.error) {
      throw new Error(`tar در دسترس نیست؛ آرشیو آپلود ساخته نشد: ${tarResult.error.message}`)
    }
    throw new Error(`tar با کد ${tarResult.status} شکست خورد: ${redactSecrets(tarResult.stderr || '').slice(0, 400)}`)
  }

  await rename(tempPath, rawPath)
  await chmodSafe(rawPath, 0o600)

  let payload = await readFile(rawPath)
  let filePath = rawPath
  let encryption = null

  if (keyFile) {
    const passphrase = (await readFile(keyFile, 'utf8')).replace(/\r?\n$/, '')
    const encryptedPayload = encryptBuffer(payload, passphrase)
    filePath = `${rawPath}.enc`
    await writeFile(filePath, encryptedPayload.data, { mode: 0o600, flag: 'wx' })
    await chmodSafe(filePath, 0o600)
    await unlink(rawPath)
    payload = encryptedPayload.data
    encryption = {
      cipher: encryptedPayload.cipher,
      salt: encryptedPayload.salt,
      iv: encryptedPayload.iv,
      tag: encryptedPayload.tag,
      keyFile: path.basename(keyFile),
    }
  } else {
    console.log('! آرشیو آپلود رمز نشده است؛ فقط برای محیط غیرتولیدی یا سیاست صریح مجاز است.')
  }

  const digest = sha256(payload)
  await writeFile(`${filePath}.sha256`, `${digest}  ${path.basename(filePath)}\n`, { mode: 0o600, flag: 'wx' })

  return {
    file: path.basename(filePath),
    files: files.length,
    bytes: payload.length,
    sha256: digest,
    encrypted: Boolean(encryption),
    encryption,
  }
}

async function main() {
  if (process.platform !== 'win32') process.umask(0o077)
  await mkdir(outDir, { recursive: true, mode: 0o700 })
  await chmodSafe(outDir, 0o700)

  const sourceDb = decodeURIComponent(new URL(config.databaseUrl).pathname.replace(/^\//, ''))
  const base = backupBaseName(sourceDb)
  const plainPath = path.join(outDir, `${base}.dump`)
  const env = postgresEnv(config.databaseUrl)

  run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--file', plainPath], env)
  await chmodSafe(plainPath, 0o600)

  const info = await stat(plainPath)
  if (!info.size) throw new Error('dump خالی است؛ پشتیبان نامعتبر تلقی شد')

  const listing = run('pg_restore', ['--list', plainPath], env).stdout
  const listingLines = listing.split(/\r?\n/).filter(Boolean).length
  if (listingLines < 5 || !listing.includes('schema_migrations')) {
    throw new Error('dump قابل بازیابی نیست یا جدول schema_migrations را ندارد')
  }

  let payload = await readFile(plainPath)
  let filePath = plainPath
  let encryption = null

  if (keyFile) {
    const passphrase = (await readFile(keyFile, 'utf8')).replace(/\r?\n$/, '')
    const encrypted = encryptBuffer(payload, passphrase)
    filePath = `${plainPath}.enc`
    await writeFile(filePath, encrypted.data, { mode: 0o600, flag: 'wx' })
    await chmodSafe(filePath, 0o600)
    await unlink(plainPath)
    payload = encrypted.data
    encryption = {
      cipher: encrypted.cipher,
      salt: encrypted.salt,
      iv: encrypted.iv,
      tag: encrypted.tag,
      keyFile: path.basename(keyFile),
    }
  } else {
    console.log('! پشتیبان رمز نشده است؛ فقط برای محیط غیرتولیدی یا سیاست صریح مجاز است.')
  }

  const digest = sha256(payload)
  await writeFile(`${filePath}.sha256`, `${digest}  ${path.basename(filePath)}\n`, { mode: 0o600, flag: 'wx' })

  const uploads = await backupUploads({ base, keyFile })

  const manifest = {
    format: 1,
    createdAt: new Date().toISOString(),
    database: sourceDb,
    file: path.basename(filePath),
    bytes: payload.length,
    sha256: digest,
    encrypted: Boolean(encryption),
    encryption,
    verified: { pgRestoreList: true, listingLines, hasSchemaMigrations: true },
    uploads,
    productVersion: APP_VERSION,
  }
  const manifestPath = path.join(outDir, `${base}.json`)
  await writeFile(`${manifestPath}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
  await rename(`${manifestPath}.tmp`, manifestPath)
  await chmodSafe(manifestPath, 0o600)

  console.log('✓ پشتیبان ساخته و با pg_restore --list بررسی شد')
  console.log(`  فایل: ${path.basename(filePath)} (${(payload.length / 1024).toFixed(1)} KB)`)
  console.log(`  هش: ${digest.slice(0, 16)}… | رمزنگاری: ${manifest.encrypted ? 'AES-256-GCM' : 'خیر'}`)
  if (uploads) {
    console.log(
      `  آپلودها: ${uploads.files} فایل، ${(uploads.bytes / 1024).toFixed(1)} KB (${path.basename(uploads.file)})`,
    )
  }

  await pruneOldBackups()
  console.log(`  مقصد: ${outDir}`)
}

try {
  await main()
} catch (error) {
  console.error(`✗ پشتیبان‌گیری شکست خورد: ${redactDatabaseUrl(redactSecrets(error.message))}`)
  process.exitCode = 1
}
