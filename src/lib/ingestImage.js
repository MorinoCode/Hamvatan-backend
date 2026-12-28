import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns'
import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'
import path from 'node:path'
import sharp from 'sharp'
import { config } from '../config.js'
import { writeEagerVariants } from './imageVariants.js'
import { deletePublicObject, objectStorageConfigured, putPublicObject } from './objectStorage.js'

// کاور خبرِ ابزار دریافت خودکار: تصویر از نشانی منبع دانلود، به WebP تبدیل و
// در فضای ذخیره‌سازی بیرونی (R2/S3) یا در صورت تنظیم‌نبودن، روی دیسک همین
// سرور گذاشته می‌شود. لینک نهایی در news_articles.cover_image_url می‌نشیند؛
// سایت هرگز تصویر را مستقیم از سایت منبع نمی‌خواند.
//
// چون نشانی از بیرون می‌آید، دانلود در برابر SSRF محافظت می‌شود: فقط http(s)،
// هر IP حل‌شده (در خود اتصال، نه فقط یک بار پیش از آن) نباید خصوصی/محلی باشد،
// سقف حجم، سقف زمان و حداکثر ۳ ریدایرکت که هر کدام دوباره بررسی می‌شوند.

const BLOCKED = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) {
  BLOCKED.addSubnet(net, prefix, 'ipv4')
}
for (const [net, prefix] of [
  ['::', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
]) {
  BLOCKED.addSubnet(net, prefix, 'ipv6')
}

export function isPublicAddress(address) {
  const family = isIP(address)
  if (!family) return false
  // هر شکل IPv4 نگاشت‌شده/ترجمه‌شده (::ffff:... یا 0:0:0:0:0:ffff:...) با قاعدهٔ IPv4 سنجیده می‌شود.
  const mapped = /^(?:0*:){5}ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address) || /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped) return isIP(mapped[1]) === 4 && !BLOCKED.check(mapped[1], 'ipv4')
  const hexMapped =
    /^(?:0*:){5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address) ||
    /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address)
  if (hexMapped) {
    const high = parseInt(hexMapped[1], 16)
    const low = parseInt(hexMapped[2], 16)
    return !BLOCKED.check(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`, 'ipv4')
  }
  return !BLOCKED.check(address, family === 6 ? 'ipv6' : 'ipv4')
}

export class CoverImageError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** lookup امن: هر IP که اتصال واقعاً به آن می‌رود بررسی می‌شود (ضد DNS rebinding). */
const guardedLookup = (isAllowed) => (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error)
    const list = addresses // all: true → always an array
    const blocked = list.find((entry) => !isAllowed(entry.address))
    if (blocked || !list.length) {
      return callback(new CoverImageError('blocked_address', 'نشانی تصویر به شبکهٔ داخلی اشاره می‌کند'))
    }
    if (options.all) return callback(null, list)
    return callback(null, list[0].address, list[0].family)
  })
}

function requestOnce(url, { timeoutMs, maxBytes, deadlineAt = Date.now() + timeoutMs }, isAllowed) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http
    // IP خام در نشانی از lookup نمی‌گذرد؛ همین‌جا بررسی می‌شود.
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (isIP(host) && !isAllowed(host)) {
      reject(new CoverImageError('blocked_address', 'نشانی تصویر به شبکهٔ داخلی اشاره می‌کند'))
      return
    }
    const remainingMs = Math.max(1, deadlineAt - Date.now())
    if (remainingMs <= 1) {
      reject(new CoverImageError('timeout', 'دانلود تصویر بیش از حد طول کشید'))
      return
    }
    let settled = false
    let req
    const finishError = (err) => {
      if (settled) return
      settled = true
      clearTimeout(wallTimer)
      reject(err)
    }
    const wallTimer = setTimeout(() => {
      const err = new CoverImageError('timeout', 'دانلود تصویر بیش از حد طول کشید')
      req?.destroy(err)
      finishError(err)
    }, Math.min(timeoutMs, remainingMs))

    req = client.get(
      url,
      {
        lookup: guardedLookup(isAllowed),
        timeout: timeoutMs,
        headers: { 'user-agent': 'HamvatanNewsIngest/2.0', accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.5' },
      },
      (res) => {
        const status = res.statusCode
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume()
          try {
            const nextUrl = new URL(res.headers.location, url)
            if (!settled) {
              settled = true
              clearTimeout(wallTimer)
              resolve({ redirect: nextUrl })
            }
          } catch {
            finishError(new CoverImageError('invalid_url', 'نشانی تصویر معتبر نیست'))
          }
          return
        }
        if (status !== 200) {
          res.resume()
          finishError(new CoverImageError('download_failed', `دانلود تصویر ناموفق بود (HTTP ${status})`))
          return
        }
        const declared = Number(res.headers['content-length'] || 0)
        if (declared > maxBytes) {
          res.destroy()
          finishError(new CoverImageError('too_large', 'حجم تصویر بیشتر از حد مجاز است'))
          return
        }
        const chunks = []
        let size = 0
        let chunkCount = 0
        res.on('data', (chunk) => {
          chunkCount += 1
          size += chunk.length
          if (size > maxBytes || chunkCount > 8192) {
            res.destroy()
            finishError(new CoverImageError('too_large', 'حجم تصویر بیشتر از حد مجاز است'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          if (!settled) {
            settled = true
            clearTimeout(wallTimer)
            resolve({ buffer: Buffer.concat(chunks) })
          }
        })
        res.on('error', (error) => finishError(error))
      },
    )
    req.on('timeout', () => req.destroy(new CoverImageError('timeout', 'دانلود تصویر بیش از حد طول کشید')))
    req.on('error', (error) =>
      finishError(error instanceof CoverImageError ? error : new CoverImageError('download_failed', 'دانلود تصویر ناموفق بود')),
    )
  })
}

/**
 * دانلود امن تصویر بیرونی؛ خروجی Buffer خام. `isAllowedAddress` فقط در تست
 * عوض می‌شود تا سرور محلی آزمون قابل دسترسی باشد.
 */
export async function downloadRemoteImage(
  rawUrl,
  settings = config.ingest.image,
  { isAllowedAddress = isPublicAddress } = {},
) {
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    throw new CoverImageError('invalid_url', 'نشانی تصویر معتبر نیست')
  }
  const deadlineAt = Date.now() + settings.timeoutMs * 2
  for (let hop = 0; hop <= 3; hop += 1) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new CoverImageError('invalid_url', 'نشانی تصویر باید http یا https باشد')
    }
    if (url.username || url.password) {
      throw new CoverImageError('invalid_url', 'نشانی تصویر نباید شامل اطلاعات ورود باشد')
    }
    const result = await requestOnce(url, { ...settings, deadlineAt }, isAllowedAddress)
    if (result.buffer) return result.buffer
    url = result.redirect
  }
  throw new CoverImageError('download_failed', 'ریدایرکت‌های تصویر بیش از حد است')
}

const ALLOWED_INGEST_FORMATS = new Set(['jpeg', 'png', 'webp', 'avif'])

/** هر فرمت مجاز که sharp بشناسد → WebP با حداکثر عرض تنظیم‌شده، بدون متادیتا. */
export async function convertToWebp(buffer, settings = config.ingest.image) {
  let image
  try {
    image = sharp(buffer, { limitInputPixels: 40_000_000, failOn: 'error' })
    const meta = await image.metadata()
    // defensive: no known input passes sharp's decode without dimensions, so untestable.
    /* c8 ignore next */
    if (!meta.width || !meta.height || !ALLOWED_INGEST_FORMATS.has(meta.format)) {
      throw new Error('unsupported image')
    }
  } catch {
    throw new CoverImageError('invalid_image', 'فایل دانلودشده تصویر معتبر نیست')
  }
  const { data, info } = await image
    .rotate()
    .resize({ width: settings.maxWidth, withoutEnlargement: true })
    .webp({ quality: settings.quality })
    .toBuffer({ resolveWithObject: true })
  return { buffer: data, width: info.width, height: info.height }
}

async function storeLocally(buffer, width) {
  const filename = `${randomUUID()}.webp`
  await mkdir(config.uploads.dir, { recursive: true })
  await writeFile(path.join(config.uploads.dir, filename), buffer, { flag: 'wx' })
  // نسخه‌های چنداندازهٔ WebP/AVIF از پیش ساخته می‌شوند تا اولین بازدید سرد نماند.
  await writeEagerVariants(buffer, filename, width).catch(() => {})
  return { url: `/api/media/news/${filename}`, key: filename }
}

async function storeRemotely(buffer) {
  const now = new Date()
  const key = `news/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${randomUUID()}.webp`
  const url = await putPublicObject({ key, body: buffer, contentType: 'image/webp' })
  return { url, key }
}

/**
 * پاک‌سازی تصویر ذخیره‌شده در صورت تکرار هم‌زمان یا شکست تراکنش ثبت خبر.
 * هم فایل S3/R2 و هم فایل محلی + variantهای آن را حذف می‌کند تا نشت فضا رخ ندهد.
 */
export async function cleanupIngestedCoverImage(ingested) {
  if (!ingested?.key) return
  if (ingested.storage === 'object') {
    await deletePublicObject({ key: ingested.key }).catch(() => {})
    return
  }
  if (ingested.storage === 'local') {
    const base = ingested.key.slice(0, ingested.key.lastIndexOf('.'))
    await unlink(path.join(config.uploads.dir, ingested.key)).catch(() => {})
    const entries = await readdir(config.uploads.dir).catch(() => [])
    for (const entry of entries) {
      if (entry.startsWith(`${base}-`)) {
        await unlink(path.join(config.uploads.dir, entry)).catch(() => {})
      }
    }
  }
}

// قابل جایگزینی در تست‌ها (بدون شبکهٔ واقعی).
const hooks = { download: downloadRemoteImage }

/** فقط برای تست: دانلودکننده را عوض می‌کند و تابع بازگردانی برمی‌گرداند. */
export function setImageDownloaderForTests(fn) {
  const previous = hooks.download
  hooks.download = fn
  return () => {
    hooks.download = previous
  }
}

/**
 * کل مسیر: دانلود → WebP → ذخیره. خروجی نشانی نهایی تصویر.
 * @returns {Promise<{ url: string, key: string, width: number, height: number, storage: 'object' | 'local' }>}
 */
export async function ingestCoverImage(sourceUrl) {
  const raw = await hooks.download(sourceUrl)
  const webp = await convertToWebp(raw)
  if (objectStorageConfigured()) {
    try {
      const stored = await storeRemotely(webp.buffer)
      return { url: stored.url, key: stored.key, width: webp.width, height: webp.height, storage: 'object' }
    } catch (error) {
      throw new CoverImageError('storage_failed', 'ذخیرهٔ تصویر ناموفق بود', { cause: error })
    }
  }
  const stored = await storeLocally(webp.buffer, webp.width)
  return { url: stored.url, key: stored.key, width: webp.width, height: webp.height, storage: 'local' }
}
