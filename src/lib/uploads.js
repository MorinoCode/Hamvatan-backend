import { statfs as defaultStatfs, readdir, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { config } from '../config.js'
import { query as dbQuery } from '../db/pool.js'

// چرخه‌ی عمر تصاویر آپلودی: نام فایل UUID است و بدون پاک‌سازی، هر تصویر رد‌شده
// یا حذف‌شده تا ابد روی دیسک می‌ماند. این ماژول سه کار می‌کند:
//   ۱) فایل‌های معتبر ذخیره‌شده را فهرست می‌کند.
//   ۲) ارجاع‌های فعلی دیتابیس را جمع می‌کند.
//   ۳) فایل‌های بی‌ارجاع و قدیمی‌تر از بازه‌ی مهلت را حذف می‌کند.

export const STORED_FILE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$/

// نسخه‌های چنداندازه (`<uuid>-640.webp|avif`) ارجاع مستقیم در دیتابیس ندارند؛
// سرنوشتشان به فایل اصلی گره خورده است.
const VARIANT_NAME_PATTERN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-\d{2,4}\.(webp|avif)$/

// هر جایی که URL تصویر در دیتابیس نگه داشته می‌شود. هر ستون تازه باید همین‌جا
// اضافه شود، وگرنه تصویرش «بی‌ارجاع» دیده و پاک می‌شود.
const REFERENCE_SQL = `
  SELECT image_url AS url FROM ad_requests WHERE image_url IS NOT NULL
  UNION ALL
  SELECT image_url FROM ad_creatives WHERE image_url IS NOT NULL
  UNION ALL
  SELECT logo_url FROM companies WHERE logo_url IS NOT NULL
  UNION ALL
  SELECT cover_image_url FROM news_articles WHERE cover_image_url IS NOT NULL
  UNION ALL
  SELECT url FROM classified_ad_images
  UNION ALL
  SELECT image_url FROM push_events WHERE image_url IS NOT NULL
`

/** نام فایل معتبر را از URL بیرون می‌کشد؛ هر چیز دیگری null است. */
export function storedFileNameFromUrl(url) {
  if (typeof url !== 'string') return null
  const candidate = url.split('?')[0].split('#')[0].split('/').filter(Boolean).pop()
  return STORED_FILE_PATTERN.test(candidate) ? candidate : null
}

export async function referencedUploadFiles(runQuery = dbQuery) {
  const { rows } = await runQuery(REFERENCE_SQL)
  const referenced = new Set()
  for (const row of rows ?? []) {
    const name = storedFileNameFromUrl(row?.url)
    if (name) referenced.add(name)
  }
  return referenced
}

export async function listStoredUploads(dir = config.uploads.dir) {
  let names
  try {
    names = await readdir(dir)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }

  const files = []
  for (const name of names) {
    if (!STORED_FILE_PATTERN.test(name)) continue
    const info = await stat(path.join(dir, name)).catch(() => null)
    if (!info?.isFile()) continue
    files.push({ name, size: info.size, mtimeMs: info.mtimeMs })
  }
  return files
}

/** فایل‌های بی‌ارجاع که از `minAgeMs` قدیمی‌ترند؛ مهلت، آپلود در حال ثبت را نجات می‌دهد. */
export function selectOrphanUploads(files, referenced, { minAgeMs, now = Date.now() } = {}) {
  const notReferenced = files.filter((file) => !referenced.has(file.name))
  if (!minAgeMs || minAgeMs <= 0) return notReferenced
  return notReferenced.filter((file) => now - file.mtimeMs >= minAgeMs)
}

/** نسخه‌های هر فایل اصلی، برای پاک شدن همراه آن (بدون شمارش در آمار اصلی). */
async function variantFilesByBase(dir) {
  const names = await readdir(dir).catch(() => [])
  const byBase = new Map()

  for (const name of names) {
    const match = VARIANT_NAME_PATTERN.exec(name)
    if (!match) continue
    const info = await stat(path.join(dir, name)).catch(() => null)
    if (!info?.isFile()) continue
    const list = byBase.get(match[1]) ?? []
    list.push({ name, size: info.size, mtimeMs: info.mtimeMs })
    byBase.set(match[1], list)
  }

  return byBase
}

/**
 * حذف حداکثر `maxDeletes` فایل در هر اجرا (قدیمی‌ترین اول) تا یک اجرا نتواند
 * ناگهان هزاران فایل را پاک کند؛ بقیه در اجرای بعدی می‌روند.
 */
export async function runUploadGc({
  dir = config.uploads.dir,
  minAgeMs = config.uploads.gcMinAgeHours * 60 * 60 * 1000,
  maxDeletes = config.uploads.gcMaxDeletes,
  runQuery = dbQuery,
  remove = unlink,
  now = Date.now(),
  logger = console,
} = {}) {
  const [files, referenced] = await Promise.all([listStoredUploads(dir), referencedUploadFiles(runQuery)])
  const orphans = selectOrphanUploads(files, referenced, { minAgeMs, now }).sort(
    (a, b) => a.mtimeMs - b.mtimeMs,
  )

  const batch = orphans.slice(0, Math.max(0, maxDeletes))
  const variants = maxDeletes > 0 ? await variantFilesByBase(dir) : new Map()
  const referencedBases = new Set(
    [...referenced].map((name) => name.slice(0, name.lastIndexOf('.'))),
  )
  const presentMainBases = new Set(
    files.map((file) => file.name.slice(0, file.name.lastIndexOf('.'))),
  )
  let removed = 0
  let freedBytes = 0

  for (const file of batch) {
    try {
      await remove(path.join(dir, file.name))
      removed += 1
      freedBytes += file.size
    } catch (error) {
      if (error.code !== 'ENOENT') {
        logger.warn?.({ err: error, file: file.name }, 'حذف تصویر بی‌ارجاع ناموفق بود')
      }
    }

    // نسخه‌های چنداندازه بی‌صاحب می‌ماندند؛ همراه فایل اصلی پاک می‌شوند.
    const base = file.name.slice(0, file.name.lastIndexOf('.'))
    for (const variant of variants.get(base) ?? []) {
      try {
        await remove(path.join(dir, variant.name))
        freedBytes += variant.size
      } catch (error) {
        if (error.code !== 'ENOENT') {
          logger.warn?.({ err: error, file: variant.name }, 'حذف نسخهٔ تصویر ناموفق بود')
        }
      }
    }
    variants.delete(base)
  }

  // پاک‌سازی فایل‌های variant یتیم که فایل اصلی‌شان پیش‌تر حذف شده ولی خودشان روی دیسک مانده‌اند.
  let remainingVariantBudget = Math.max(0, maxDeletes - removed)
  for (const [base, list] of variants) {
    if (remainingVariantBudget <= 0) break
    if (referencedBases.has(base) || presentMainBases.has(base)) continue
    for (const variant of list) {
      if (remainingVariantBudget <= 0) break
      if (minAgeMs && minAgeMs > 0 && now - variant.mtimeMs < minAgeMs) continue
      try {
        await remove(path.join(dir, variant.name))
        freedBytes += variant.size
        remainingVariantBudget -= 1
      } catch (error) {
        if (error.code !== 'ENOENT') {
          logger.warn?.({ err: error, file: variant.name }, 'حذف نسخهٔ یتیم تصویر ناموفق بود')
        }
      }
    }
  }

  const result = {
    scanned: files.length,
    referenced: referenced.size,
    orphans: orphans.length,
    removed,
    freedBytes,
    pending: Math.max(0, orphans.length - removed),
  }
  logger.info?.(result, 'upload gc finished')
  return result
}

/** وضعیت فضای دیسک برای هشدار: درصد مصرف و بایت‌های آزاد. */
export async function collectDiskUsage({
  dir = config.uploads.dir,
  alertPercent = config.uploads.diskAlertPercent,
  statfs = defaultStatfs,
} = {}) {
  try {
    const stats = await statfs(dir)
    const blockSize = Number(stats.bsize)
    const total = Number(stats.blocks) * blockSize
    const freeBytes = Number(stats.bavail) * blockSize
    const usedPercent = total > 0 ? Math.round(((total - freeBytes) / total) * 1000) / 10 : 0

    return {
      status: usedPercent >= alertPercent ? 'low' : 'ok',
      usedPercent,
      freeBytes,
      alertPercent,
    }
  } catch {
    // مقدار نامعلوم (مثلاً پلتفرم بدون statfs) هشدار نمی‌دهد ولی پنهان هم نمی‌شود.
    return { status: 'unknown', usedPercent: null, freeBytes: null, alertPercent }
  }
}
