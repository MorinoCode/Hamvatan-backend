import { z } from 'zod'
import { query } from '../db/pool.js'
import { requireAuth } from '../lib/authGuard.js'
import { HttpError } from '../lib/httpError.js'
import { parseBody } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import {
  boundedText,
  emailField,
  findDuplicate,
  listingReceipt,
  moneyField,
  newListingSlug,
  optionalHttpUrl,
  optionalSlugField,
  phoneField,
  slugField,
} from '../lib/listingSubmission.js'

// enum دیتابیس با اسلاگ فرانت هم‌نام نیست (full_time ↔ full-time).
export const EMPLOYMENT_TYPES = {
  'full-time': 'full_time',
  'part-time': 'part_time',
  remote: 'remote',
  internship: 'internship',
  temporary: 'temporary',
}

const submissionSchema = z.object({
  title: boundedText(3, 120, 'عنوان'),
  description: boundedText(10, 2000, 'توضیحات'),
  categorySlug: slugField,
  citySlug: optionalSlugField,
  employmentType: z.enum(Object.keys(EMPLOYMENT_TYPES), { error: 'نوع همکاری معتبر نیست' }),
  companyName: boundedText(2, 120, 'نام کارفرما'),
  contactEmail: emailField,
  contactPhone: phoneField,
  applyUrl: optionalHttpUrl(2048, 'نشانی درخواست'),
  salaryMin: moneyField,
  salaryMax: moneyField,
})

function unprocessable(fields) {
  return new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}

/**
 * ثبت آگهی کاری: فقط برای کاربران واردشده؛ نویسنده به نشست فعلی متصل می‌شود
 * و هیچ ردیفی بدون تأیید بازبین منتشر نمی‌شود.
 */
export function registerJobSubmissionRoute(app) {
  app.post(
    '/',
    {
      preHandler: requireAuth(),
      config: { rateLimit: { max: 5, timeWindow: '10 minutes', keyGenerator: ipRateLimitKey } },
    },
    async (request, reply) => {
      const data = parseBody(submissionSchema, request.body)

      if (data.salaryMin !== null && data.salaryMax !== null && data.salaryMin > data.salaryMax) {
        throw unprocessable({ salaryMin: 'حداقل حقوق نباید بیشتر از حداکثر باشد' })
      }

      const { rows: categories } = await query(
        'SELECT id FROM job_categories WHERE slug = $1 AND is_active',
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
        table: 'job_ads',
        email: data.contactEmail,
        title: data.title,
      })

      // فیلدهای ممتاز (status، published_at، user_id، reviewed_*) هرگز از بدنهٔ
      // درخواست خوانده نمی‌شوند: اسکیمای بالا آن‌ها را حذف می‌کند و این INSERT
      // وضعیت را همیشه literal «pending_review» و نویسنده را فقط از نشست می‌نویسد.
      const { rows } = await query(
        `INSERT INTO job_ads
           (slug, category_id, location_id, title, description, employment_type,
            company_name, contact_email, apply_url, salary_min, salary_max,
            status, duplicate_of, user_id, contact_phone)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                 'pending_review', $12, $13, $14)
         RETURNING id, slug, status, created_at, public_token`,
        [
          newListingSlug(),
          categories[0].id,
          locationId,
          data.title,
          data.description,
          EMPLOYMENT_TYPES[data.employmentType],
          data.companyName,
          data.contactEmail,
          data.applyUrl,
          data.salaryMin,
          data.salaryMax,
          duplicateOf,
          request.authUser?.id ?? null,
          data.contactPhone,
        ],
      )

      // پاسخ حاوی statusToken است؛ هرگز کش نشود.
      reply.header('Cache-Control', 'no-store')
      return reply
        .code(201)
        .send(listingReceipt(rows[0], { kind: 'job', duplicate: duplicateOf !== null }))
    },
  )
}
