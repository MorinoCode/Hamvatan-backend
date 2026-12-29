import { createReadStream } from 'node:fs'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import sharp from 'sharp'
import { config } from '../config.js'
import { requireAuth, requireRole } from '../lib/authGuard.js'
import { csrfTokenIsValid } from '../lib/csrf.js'
import { detectImage, IMAGE_CONTENT_TYPES } from '../lib/imageFile.js'
import { HttpError } from '../lib/httpError.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import {
  ensureVariant,
  VARIANT_CONTENT_TYPES,
  VARIANT_FILE_PATTERN,
  writeEagerVariants,
} from '../lib/imageVariants.js'

// آپلود تصویرهای پنل (آگهی و لوگوی کسب‌وکار): فایل از پنل می‌آید، همین‌جا
// اعتبارسنجی و روی دیسک ذخیره می‌شود و فقط یک URL هم‌مبدأ برمی‌گردد. فیلد
// image_url / logo_url در دیتابیس همان URL را نگه می‌دارد؛ پس مسیر URL دستی
// هم بدون تغییر کار می‌کند.

const STORED_FILE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$/

function uploadError(code, message) {
  return new HttpError(422, message, { code })
}

async function handleImageUpload(request, reply, publicPath, { minWidth = 0 } = {}) {
  if (!request.isMultipart()) {
    throw new HttpError(415, 'تصویر باید به‌صورت multipart/form-data ارسال شود', { code: 'unsupported_media_type' })
  }

  let part
  try {
    part = await request.file()
  } catch (error) {
    // multipart با {files:1, fields:0, parts:1, fileSize} ثبت شده و نقض هر سقف
    // را خودش پیش از تحویل part به app-level error mapper می‌دهد؛ این شاخه‌ها
    // با قرارداد فعلی پلاگین قابل اجرا نیستند (پاسخ ۴۱۳ از mapper می‌آید).
    /* c8 ignore start */
    if (error.code === 'FST_REQ_FILE_TOO_LARGE' || error.code === 'FST_FILES_LIMIT' || error.code === 'FST_PARTS_LIMIT') {
      throw new HttpError(413, 'حجم تصویر بیشتر از حد مجاز (۲ مگابایت) است', { code: 'file_too_large' })
    }
    /* c8 ignore stop */
    throw error
  }

  if (!part || part.fieldname !== 'file') {
    throw uploadError('missing_file', 'فایل تصویر را انتخاب کنید')
  }

  let buffer
  try {
    buffer = await part.toBuffer()
  } catch (error) {
    // همان قرارداد: سقف fileSize پیش از toBuffer توسط پلاگین اعمال می‌شود.
    /* c8 ignore start */
    if (error.code === 'FST_REQ_FILE_TOO_LARGE') {
      throw new HttpError(413, 'حجم تصویر بیشتر از حد مجاز (۲ مگابایت) است', { code: 'file_too_large' })
    }
    throw error
  }
  /* c8 ignore stop */

  if (!buffer.length) throw uploadError('empty_file', 'فایل انتخابی خالی است')

  const image = detectImage(buffer)
  if (!image) {
    throw uploadError('invalid_image', 'فایل باید تصویر معتبر PNG، JPEG یا WebP باشد')
  }

  const { maxDimension } = config.uploads
  if (image.width > maxDimension || image.height > maxDimension) {
    throw uploadError(
      'image_too_large',
      `ابعاد تصویر باید حداکثر ${maxDimension}×${maxDimension} پیکسل باشد (این تصویر ${image.width}×${image.height} است)`,
    )
  }

  // کف عرض برای کاور خبر: همین فایل در og:image، twitter:image و image sitemap
  // هم می‌رود و کارت شبکه‌های اجتماعی نزدیک ۱۲۰۰px عرض می‌خواهد؛ تصویر باریک‌تر
  // یا کشیده می‌شود یا کم‌ارزش اعلام می‌شود. خطا با اندازهٔ واقعی، تا مدیر بداند
  // چه چیزی آپلود کرده است.
  if (minWidth && image.width < minWidth) {
    throw uploadError(
      'image_too_small',
      `عرض تصویر کاور باید حداقل ${minWidth} پیکسل باشد (این تصویر ${image.width}×${image.height} است)`,
    )
  }

  // بازرمزگذاری کامل تصویر با sharp و حذف متادیتا تا فایل‌های polyglot یا بدنهٔ
  // آسیب‌دیده ذخیره و سرو نشوند.
  let sanitizedBuffer
  let sanitizedWidth = image.width
  let sanitizedHeight = image.height
  try {
    const pipeline = sharp(buffer, { failOn: 'error', limitInputPixels: maxDimension * maxDimension }).rotate()
    if (image.ext === 'png') pipeline.png()
    else if (image.ext === 'jpg') pipeline.jpeg({ quality: 90 })
    else pipeline.webp({ quality: 88 })
    const encoded = await pipeline.toBuffer({ resolveWithObject: true })
    sanitizedBuffer = encoded.data
    sanitizedWidth = encoded.info.width || image.width
    sanitizedHeight = encoded.info.height || image.height
  } catch {
    throw uploadError('invalid_image', 'فایل باید تصویر معتبر PNG، JPEG یا WebP باشد')
  }

  if (sanitizedWidth > maxDimension || sanitizedHeight > maxDimension) {
    throw uploadError(
      'image_too_large',
      `ابعاد تصویر باید حداکثر ${maxDimension}×${maxDimension} پیکسل باشد (این تصویر ${sanitizedWidth}×${sanitizedHeight} است)`,
    )
  }

  if (minWidth && sanitizedWidth < minWidth) {
    throw uploadError(
      'image_too_small',
      `عرض تصویر کاور باید حداقل ${minWidth} پیکسل باشد (این تصویر ${sanitizedWidth}×${sanitizedHeight} است)`,
    )
  }

  const filename = `${randomUUID()}.${image.ext}`
  await mkdir(config.uploads.dir, { recursive: true })
  await writeFile(path.join(config.uploads.dir, filename), sanitizedBuffer, { flag: 'wx' })

  const variants = await writeEagerVariants(sanitizedBuffer, filename, sanitizedWidth, {
    logger: request.log,
  })

  return reply.code(201).send({
    url: `${publicPath}/${filename}`,
    width: sanitizedWidth,
    height: sanitizedHeight,
    size: sanitizedBuffer.length,
    mimeType: image.mime,
    variants,
  })
}

/** فایل اصلی با همان UUID، هر پسوندی که داشته باشد. */
async function findBaseFile(dir, base) {
  for (const ext of ['png', 'jpg', 'webp']) {
    const candidate = `${base}.${ext}`
    const info = await stat(path.join(dir, candidate)).catch(() => null)
    if (info?.isFile()) return candidate
  }
  return null
}

function notFound() {
  return new HttpError(404, 'تصویر پیدا نشد', { code: 'not_found' })
}

// سرو عمومی تصاویر: نام فایل UUID است، پس محتوا تغییرناپذیر و قابل کش طولانی است.
// این مسیرها بدون گاردند تا سایت (و نه فقط پنل) بتواند تصویر را نشان دهد.
//
// `<uuid>-<width>.webp|avif` نسخهٔ بهینه است و هنگام آپلود ساخته می‌شود؛ اگر
// نبود (نردبان تغییرکرده، خطای گذرای آپلود) همین‌جا ساخته و کش می‌شود. فقط
// اندازه‌هایی که در نردبان همان تصویر هستند پذیرفته می‌شوند؛ درخواست عرض
// دلخواه، رمزگذاری بی‌سقف نمی‌سازد.
async function serveStoredImage(request, reply) {
  const { file } = request.params
  const dir = config.uploads.dir
  let storagePath
  let contentType

  if (STORED_FILE_PATTERN.test(file)) {
    storagePath = path.join(dir, file)
    const ext = file.slice(file.lastIndexOf('.') + 1)
    contentType = IMAGE_CONTENT_TYPES[ext]
    const info = await stat(storagePath).catch(() => null)
    if (!info?.isFile()) throw notFound()
  } else {
    const variant = VARIANT_FILE_PATTERN.exec(file)
    if (!variant) throw notFound()

    const [, base, rawWidth, format] = variant
    const source = await findBaseFile(dir, base)
    if (!source) throw notFound()

    // ensureVariant خودش عرض را با نردبان/عرض اصلی می‌سنجد و بزرگ‌تر از اصل
    // را بزرگ‌نمایی نمی‌کند؛ خطا (عرض غیرمجاز، فایل خراب) همان ۴۰۴ است.
    storagePath = await ensureVariant(source, Number(rawWidth), format, { dir }).catch(() => null)
    if (!storagePath) throw notFound()
    contentType = VARIANT_CONTENT_TYPES[format]
  }

  const stream = createReadStream(storagePath)

  return reply
    .type(contentType)
    .header('Cross-Origin-Resource-Policy', 'cross-origin')
    .header('Cache-Control', 'public, max-age=31536000, immutable')
    .send(stream)
}

export async function mediaRoutes(app) {
  app.addHook('onRequest', async (request) => {
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return
    if (request.sessionTokenHash && !csrfTokenIsValid(request)) {
      throw new HttpError(403, 'نشانهٔ امنیتی (CSRF) نامعتبر است؛ صفحه را تازه کنید', {
        code: 'csrf_token_invalid',
      })
    }
  })

  // آپلود پنل هم سقف نرخ دارد: هر فایل تا ۲ مگابایت روی دیسک می‌نشیند و یک
  // کلاینت تکراری/معیوب نباید بتواند دیسک را در دقیقه پر کند.
  app.post(
    '/admin/ad-images',
    {
      // ناظر محتوای درخواست تبلیغ (از جمله تصویر) را ویرایش می‌کند؛ آپلود همان دامنه است.
      preHandler: requireRole('admin', 'moderator'),
      config: { rateLimit: config.rateLimits.panelUpload },
    },
    (request, reply) => handleImageUpload(request, reply, config.uploads.publicPath),
  )

  // لوگوی کسب‌وکار مسیر عمومی جدا دارد تا URL آگهی و پروفایل قاطی نشوند.
  app.post(
    '/admin/business-images',
    {
      preHandler: requireRole('admin'),
      config: { rateLimit: config.rateLimits.panelUpload },
    },
    (request, reply) => handleImageUpload(request, reply, '/api/media/businesses'),
  )

  // کاور خبر: همان pipeline آگهی، مسیر عمومی جدا تا URL خبر با آگهی/لوگو
  // قاطی نشود. URL برمی‌گردد و در `news_articles.cover_image_url` می‌نشیند.
  app.post(
    '/admin/news-images',
    {
      preHandler: requireRole('admin'),
      config: { rateLimit: config.rateLimits.panelUpload },
    },
    (request, reply) =>
      handleImageUpload(request, reply, '/api/media/news', {
        minWidth: config.uploads.minNewsImageWidth,
      }),
  )

  // تصویر آگهی متفرقه فقط برای کاربران واردشده (همراه با سقف نرخ)؛ فایل تا
  // تأیید مدیر فقط در صف بازبینی استفاده می‌شود و مسیر عمومی جدا دارد.
  app.post(
    '/classifieds/images',
    {
      preHandler: requireAuth(),
      config: { rateLimit: { ...config.rateLimits.publicUpload, keyGenerator: ipRateLimitKey } },
    },
    (request, reply) => handleImageUpload(request, reply, '/api/media/classifieds'),
  )

  app.post(
    '/ad-requests/images',
    { config: { rateLimit: { ...config.rateLimits.adRequestUpload, keyGenerator: ipRateLimitKey } } },
    (request, reply) => handleImageUpload(request, reply, '/api/media/ad-requests'),
  )

  app.get('/media/ads/:file', serveStoredImage)
  app.get('/media/businesses/:file', serveStoredImage)
  app.get('/media/classifieds/:file', serveStoredImage)
  app.get('/media/ad-requests/:file', serveStoredImage)
  // کاور خبر هم‌مبدأ سرو می‌شود تا سایت بتواند بدون مبدأ خارجی آن را نشان دهد.
  // نام فایل UUID است، پس کش طولانی و تغییرناپذیر امن است.
  app.get('/media/news/:file', serveStoredImage)
}
