import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { query, withTransaction } from '../db/pool.js'
import { config } from '../config.js'
import { requireAuth } from '../lib/authGuard.js'
import { detectImage } from '../lib/imageFile.js'
import { HttpError } from '../lib/httpError.js'
import { parseBody } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import {
  assertImageDimensions,
  boundedText,
  classifiedImagesField,
  emailField,
  findDuplicate,
  listingReceipt,
  moneyField,
  newListingSlug,
  normalizeClassifiedImages,
  nullableDimension,
  nullableImageUrl,
  optionalSlugField,
  phoneField,
  priceFieldErrors,
  slugField,
} from '../lib/listingSubmission.js'

const submissionSchema = z.object({
  title: boundedText(3, 120, 'عنوان'),
  description: boundedText(10, 2000, 'توضیحات'),
  categorySlug: slugField,
  citySlug: optionalSlugField,
  priceType: z
    .enum(['fixed', 'negotiable', 'free', 'per_month'], {
      error: 'نوع قیمت معتبر نیست',
    })
    .default('negotiable'),
  priceAmount: moneyField,
  contactName: boundedText(2, 120, 'نام تماس'),
  contactEmail: emailField,
  contactPhone: phoneField,
  imageUrl: nullableImageUrl,
  imageWidth: nullableDimension,
  imageHeight: nullableDimension,
  images: classifiedImagesField,
})

function unprocessable(fields) {
  return new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}

/**
 * ثبت آگهی متفرقه: فقط برای کاربران واردشده؛ نویسنده به نشست متصل می‌شود
 * و تشخیص تکراری فقط علامت می‌زند؛ تصمیم با بازبین است.
 */
export function registerClassifiedSubmissionRoute(app) {
  app.post(
    '/',
    {
      preHandler: requireAuth(),
      config: { rateLimit: { max: 5, timeWindow: '10 minutes', keyGenerator: ipRateLimitKey } },
    },
    async (request, reply) => {
      const data = parseBody(submissionSchema, request.body)

      const priceErrors = priceFieldErrors(data)
      if (priceErrors) throw unprocessable(priceErrors)
      const dimensionErrors = assertImageDimensions(data)
      if (dimensionErrors) throw unprocessable(dimensionErrors)

      const { rows: categories } = await query(
        'SELECT id FROM classified_categories WHERE slug = $1 AND is_active',
        [data.categorySlug],
      )
      if (!categories[0]) throw unprocessable({ categorySlug: 'این دسته وجود ندارد یا غیرفعال است' })

      let locationId = null
      if (data.citySlug) {
        const { rows: cities } = await query(
          'SELECT id FROM locations WHERE slug = $1 AND is_active',
          [data.citySlug],
        )
        if (!cities[0]) throw unprocessable({ citySlug: 'این شهر وجود ندارد یا غیرفعال است' })
        locationId = cities[0].id
      }

      const duplicateOf = await findDuplicate({
        query,
        table: 'classified_ads',
        email: data.contactEmail,
        title: data.title,
      })

      const row = await withTransaction(async (client) => {
        const { rows } = await client.query(
          `INSERT INTO classified_ads
             (slug, category_id, location_id, title, description,
              price_amount, price_type, contact_name, contact_email, contact_phone,
              status, duplicate_of, user_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending_review', $11, $12)
           RETURNING id, slug, status, created_at, public_token`,
          [
            newListingSlug(),
            categories[0].id,
            locationId,
            data.title,
            data.description,
            data.priceAmount,
            data.priceType,
            data.contactName,
            data.contactEmail,
            data.contactPhone,
            duplicateOf,
            request.authUser?.id ?? null,
          ],
        )

        const ad = rows[0]
        const gallery = normalizeClassifiedImages(data) ?? []
        for (let index = 0; index < gallery.length; index += 1) {
          const entry = gallery[index]
          const fileName = path.basename(entry.url)
          const filePath = path.join(config.uploads.dir, fileName)
          let realWidth = entry.width
          let realHeight = entry.height

          try {
            const info = await stat(filePath)
            if (info.isFile()) {
              const fileBuffer = await readFile(filePath)
              const image = detectImage(fileBuffer)
              if (image) {
                realWidth = image.width
                realHeight = image.height
              }
            }
          } catch {
            // اگر فایل روی دیسک محلی نبود، از ابعاد اعتبارسنجی‌شده استفاده می‌شود.
          }

          await client.query(
            `INSERT INTO classified_ad_images (ad_id, url, width, height, sort_order)
             VALUES ($1, $2, $3, $4, $5)`,
            [ad.id, entry.url, realWidth, realHeight, index],
          )
        }
        return ad
      })

      // پاسخ حاوی statusToken است؛ هرگز کش نشود.
      reply.header('Cache-Control', 'no-store')
      return reply
        .code(201)
        .send(listingReceipt(row, { kind: 'classified', duplicate: duplicateOf !== null }))
    },
  )
}
