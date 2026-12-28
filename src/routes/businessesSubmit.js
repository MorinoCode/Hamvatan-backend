import { z } from 'zod'
import { query } from '../db/pool.js'
import { requireAuth } from '../lib/authGuard.js'
import { HttpError } from '../lib/httpError.js'
import { parseBody } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import {
  boundedText,
  emailField,
  newListingSlug,
  optionalBoundedText,
  optionalHttpUrl,
  optionalSlugField,
  phoneField,
  slugField,
} from '../lib/listingSubmission.js'

const businessSubmissionSchema = z.object({
  name: boundedText(2, 120, 'نام کسب‌وکار'),
  categorySlug: slugField,
  citySlug: optionalSlugField,
  tagline: optionalBoundedText(160, 'معرفی کوتاه'),
  description: boundedText(10, 5000, 'توضیحات کسب‌وکار'),
  contactEmail: emailField,
  contactPhone: phoneField,
  websiteUrl: optionalHttpUrl(2048, 'نشانی وب‌سایت'),
  address: optionalBoundedText(240, 'آدرس'),
  mapsUrl: optionalHttpUrl(2048, 'لینک نقشه'),
  openingHours: optionalBoundedText(240, 'ساعات کاری'),
  instagramUrl: optionalHttpUrl(500, 'لینک اینستاگرام'),
  telegramUrl: optionalHttpUrl(500, 'لینک تلگرام'),
})

/** ثبت درخواست معرفی کسب‌وکار توسط کاربر واردشده (ورود به صف بازبینی ادمین؛ پیش‌نویس تا تأیید). */
export function registerBusinessSubmissionRoute(app) {
  app.post(
    '/',
    {
      preHandler: requireAuth(),
      config: { rateLimit: { max: 5, timeWindow: '10 minutes', keyGenerator: ipRateLimitKey } },
    },
    async (request, reply) => {
      const data = parseBody(businessSubmissionSchema, request.body)

      const { rows: categories } = await query(
        'SELECT id FROM business_categories WHERE slug = $1 AND is_active',
        [data.categorySlug],
      )
      if (!categories[0]) {
        throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', {
          code: 'validation_failed',
          fields: { categorySlug: 'این دسته وجود ندارد یا غیرفعال است' },
        })
      }

      let locationId = null
      if (data.citySlug) {
        const { rows: cities } = await query(
          'SELECT id FROM locations WHERE slug = $1 AND is_active',
          [data.citySlug],
        )
        if (!cities[0]) {
          throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', {
            code: 'validation_failed',
            fields: { citySlug: 'این شهر وجود ندارد یا غیرفعال است' },
          })
        }
        locationId = cities[0].id
      }

      const { rows } = await query(
        `INSERT INTO companies
           (slug, name, category_id, location_id, tagline, description,
            contact_email, contact_phone, website_url,
            address, maps_url, opening_hours, instagram_url, telegram_url,
            is_published, submission_status, submitted_by_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, false, 'pending_review', $15)
         RETURNING id, slug, name, created_at`,
        [
          `biz-${newListingSlug()}`,
          data.name,
          categories[0].id,
          locationId,
          data.tagline,
          data.description,
          data.contactEmail,
          data.contactPhone,
          data.websiteUrl,
          data.address,
          data.mapsUrl,
          data.openingHours,
          data.instagramUrl,
          data.telegramUrl,
          request.authUser.id,
        ],
      )

      const created = rows[0]
      reply.header('Cache-Control', 'no-store')
      return reply.code(201).send({
        id: String(created.id),
        slug: created.slug,
        name: created.name,
        status: 'pending_review',
        createdAt: new Date(created.created_at).toISOString(),
        message: 'درخواست معرفی کسب‌وکار شما ثبت شد و پس از بررسی تیم مدیریت در سایت منتشر می‌شود.',
      })
    },
  )
}
