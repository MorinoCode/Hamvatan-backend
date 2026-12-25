import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { config } from '../config.js'

// نسخه‌های چنداندازه‌ی تصویرهای آپلودی.
//
// نام فایل اصلی `<uuid>.<ext>` است و نسخه‌ها با پسوند اندازه ساخته می‌شوند:
//   `<uuid>-640.webp`، `<uuid>-640.avif`
// بنابراین URL نسخه‌ها از روی همان URL ذخیره‌شده در دیتابیس ساخته می‌شود و
// نیازی به ستون تازه یا درخواست اضافه برای کشف اندازه‌ها نیست.
//
// هر دو فرمت (WebP و AVIF) هنگام آپلود ساخته می‌شوند تا اولین بازدید — که
// کاور خبر با `preload` همان کاندید AVIF را می‌خواهد — منتظر رمزگذاری نماند.
// هر اندازه‌ای که هنگام آپلود ساخته نشده باشد (نردبان تغییرکرده، خطای گذرا)،
// در اولین درخواست ساخته و کنار فایل اصلی کش می‌شود؛ مسیر سرو تصویر همان کش
// طولانی و تغییرناپذیر را دارد، پس این هزینه یک بار است.

export const VARIANT_CONTENT_TYPES = {
  webp: 'image/webp',
  avif: 'image/avif',
}

// فرمت‌هایی که هنگام آپلود ساخته می‌شوند، به همین ترتیب.
export const EAGER_VARIANT_FORMATS = ['webp', 'avif']

export const VARIANT_FILE_PATTERN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(\d{2,4})\.(webp|avif)$/

/** نام فایل اصلی از URL یا نام ذخیره‌شده: `<uuid>.png` → base و ext. */
export function splitStoredName(fileName) {
  const dot = fileName.lastIndexOf('.')
  if (dot <= 0) return null
  return { base: fileName.slice(0, dot), ext: fileName.slice(dot + 1).toLowerCase() }
}

export function variantFileName(fileName, width, format) {
  const parts = splitStoredName(fileName)
  if (!parts) throw new Error(`invalid stored file name: ${fileName}`)
  return `${parts.base}-${width}.${format}`
}

/**
 * اندازه‌های معنادار برای یک تصویر با عرض `width`: نردبان تنظیم‌شده که از
 * عرض اصلی بزرگ‌تر نیست + خود عرض اصلی (تا بزرگ‌ترین حالت هم بهینه باشد).
 */
export function variantWidths(width) {
  if (!Number.isFinite(width) || width < 1) return []
  const original = Math.round(width)
  const ladder = config.uploads.variantWidths.filter((candidate) => candidate <= original)
  return [...new Set([...ladder, original])].sort((a, b) => a - b)
}

/**
 * عرض درخواستی را به اندازه‌ٔ قابل ساخت تبدیل می‌کند:
 * - فقط عرضهای نردبان یا خود عرض اصلی پذیرفته می‌شوند (درخواست دلخواه = ۴۰۴).
 * - بزرگ‌تر از عرض اصلی هرگز بزرگ‌نمایی نمی‌شود؛ در همان عرض اصلی ساخته می‌شود.
 * این «محدودسازی» باعث می‌شود کلاینت بتواند برای لوگو (که ابعادش در دیتابیس
 * نیست) نردبان ثابت بفرستد و همیشه پاسخ بگیرد.
 */
export function planVariant(requestedWidth, naturalWidth) {
  const natural = Math.round(naturalWidth)
  if (!Number.isInteger(requestedWidth) || requestedWidth < 16) return null
  if (requestedWidth > config.uploads.maxDimension) return null
  const allowed = requestedWidth === natural || config.uploads.variantWidths.includes(requestedWidth)
  if (!allowed) return null
  return { width: Math.min(requestedWidth, natural) }
}

const ENCODE_MAX_PIXELS = 4096 * 4096
const MAX_CONCURRENT_VARIANTS = 4
const MAX_VARIANT_WAITERS = 32
const VARIANT_WAIT_TIMEOUT_MS = 10_000
let activeVariantJobs = 0
const variantWaiters = []

async function withVariantSlot(task) {
  if (activeVariantJobs >= MAX_CONCURRENT_VARIANTS) {
    if (variantWaiters.length >= MAX_VARIANT_WAITERS) {
      throw new Error('variant_queue_full')
    }
    await new Promise((resolve, reject) => {
      let waiter
      const timer = setTimeout(() => {
        const index = variantWaiters.indexOf(waiter)
        if (index >= 0) variantWaiters.splice(index, 1)
        reject(new Error('variant_wait_timeout'))
      }, VARIANT_WAIT_TIMEOUT_MS)
      waiter = () => {
        clearTimeout(timer)
        resolve()
      }
      variantWaiters.push(waiter)
    })
  }
  activeVariantJobs += 1
  try {
    return await task()
  } finally {
    activeVariantJobs = Math.max(0, activeVariantJobs - 1)
    const next = variantWaiters.shift()
    if (next) next()
  }
}

function encode(buffer, width, format) {
  const pipeline = sharp(buffer, { failOn: 'none', limitInputPixels: ENCODE_MAX_PIXELS })
    .rotate() // EXIF orientation
    .resize({ width, withoutEnlargement: true })

  // AVIF با کیفیت پایین‌تر از WebP نوشته می‌شود: در همین کیفیت روی تصویرهای
  // واقعی از WebP کوچک‌تر است (اندازه‌گیری در BRAIN بک‌اند).
  if (format === 'avif') return pipeline.avif({ quality: 45, effort: 4 }).toBuffer()
  return pipeline.webp({ quality: 78 }).toBuffer()
}

const inflight = new Map()
const failedVariantCache = new Map()
const FAILED_VARIANT_TTL_MS = 60_000

/** مسیر نسخه را برمی‌گرداند؛ اگر نبود از فایل اصلی می‌سازد و کش می‌کند. */
export async function ensureVariant(
  fileName,
  requestedWidth,
  format,
  { dir = config.uploads.dir, naturalWidth = null } = {},
) {
  if (!VARIANT_CONTENT_TYPES[format]) throw new Error(`unsupported variant format: ${format}`)

  const natural = naturalWidth ?? (await storedImageWidth(fileName, { dir }))
  if (!natural) throw new Error('source image not readable')
  const plan = planVariant(requestedWidth, natural)
  if (!plan) throw new Error('unsupported variant width')

  const target = path.join(dir, variantFileName(fileName, requestedWidth, format))
  const failedAt = failedVariantCache.get(target)
  if (failedAt && Date.now() - failedAt < FAILED_VARIANT_TTL_MS) {
    throw new Error('variant encoding recently failed')
  }

  const existing = await stat(target).catch(() => null)
  if (existing?.isFile()) return target

  // درخواست‌های هم‌زمان یک اندازه، یک بار رمزگذاری می‌شوند.
  const pending = inflight.get(target)
  if (pending) return pending

  const promise = withVariantSlot(async () => {
    const source = await readFile(path.join(dir, fileName))
    const data = await encode(source, plan.width, format)
    await mkdir(dir, { recursive: true })
    await writeFile(target, data, { flag: 'wx' }).catch((error) => {
      if (error.code !== 'EEXIST') throw error
    })
    return target
  })
    .catch((err) => {
      if (failedVariantCache.size >= 500) failedVariantCache.clear()
      failedVariantCache.set(target, Date.now())
      throw err
    })
    .finally(() => inflight.delete(target))

  inflight.set(target, promise)
  return promise
}

const WIDTH_CACHE_LIMIT = 1000
const widthCache = new Map()

/** عرض تصویر اصلی از هدر فایل (بدون رمزگشایی کامل)؛ برای اعتبارسنجی اندازه‌ها. */
export async function storedImageWidth(
  fileName,
  { dir = config.uploads.dir, cacheLimit = WIDTH_CACHE_LIMIT } = {},
) {
  const cached = widthCache.get(fileName)
  if (cached) return cached

  const meta = await sharp(path.join(dir, fileName), { limitInputPixels: ENCODE_MAX_PIXELS }).metadata()
  // عرض تعریف‌نشده یعنی فایل قابل رمزگشایی نیست؛ `ensureVariant` همان را به
  // خطای «تصویر خواندنی نیست» تبدیل می‌کند.
  // sharp برای همهٔ فرمت‌های آپلود (png/jpeg/webp/avif) این شیء را پر می‌کند و
  // عرض اصلاح‌شده با چرخش EXIF همان چیزی است که برای ساخت نسخه لازم داریم.
  const width = meta.autoOrient.width
  if (widthCache.size >= cacheLimit) widthCache.clear()
  widthCache.set(fileName, width)
  return width
}

/**
 * نسخه‌های WebP و AVIF را هنگام آپلود از همان بافر می‌سازد (بدون خواندن دوبارهٔ
 * فایل و بدون درخواست اولیهٔ سرد). خطای یک اندازه/فرمت نباید آپلود را بشکند؛
 * فایل اصلی ذخیره شده و همان نسخه در اولین درخواست ساخته می‌شود.
 *
 * دو فرمتِ هر اندازه با هم رمزگذاری می‌شوند؛ هر دو از یک بافر ورودی می‌خوانند و
 * رمزگذاری AVIF (effort 4) بخش عمدهٔ زمان است، پس موازی‌کردن آن‌ها زمان آپلود را
 * تقریباً به کندترین فرمت می‌رساند. حافظه در حد دو نسخهٔ یک اندازه بالاست.
 */
export async function writeEagerVariants(
  buffer,
  fileName,
  width,
  { dir = config.uploads.dir, logger = null, formats = EAGER_VARIANT_FORMATS } = {},
) {
  const written = []
  await mkdir(dir, { recursive: true })

  for (const size of variantWidths(width)) {
    const results = await Promise.all(
      formats.map(async (format) => {
        const target = path.join(dir, variantFileName(fileName, size, format))
        try {
          const data = await withVariantSlot(() => encode(buffer, size, format))
          await writeFile(target, data, { flag: 'wx' })
          return { width: size, format, bytes: data.length }
        } catch (error) {
          // فایل موجود یعنی نسخه آماده است؛ ساخت دوباره لازم نیست.
          if (error.code === 'EEXIST') return null
          logger?.warn?.({ err: error, fileName, width: size, format }, 'ساخت نسخهٔ تصویر ناموفق بود')
          return null
        }
      }),
    )
    for (const item of results) if (item) written.push(item)
  }

  return written
}
