import { z } from 'zod'
import { HttpError } from '../lib/httpError.js'
import { parseBody } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import { normalizeEmail, sanitizePlainText } from '../lib/sanitize.js'
import { createContentReport, REPORT_REASONS, REPORT_TARGET_TYPES } from '../lib/contentReports.js'

// گزارش تخلف عمومی (بدون حساب کاربری).
//
// فقط محتوای منتشرشده گزارش‌پذیر است و پاسخ هیچ شناسه‌ای برنمی‌گرداند؛ فرم
// عمومی نباید راهی برای شمارش گزارش‌ها یا محتوای پیش‌نویس باشد. تکرار گزارش
// همان محتوا ردیف جدید نمی‌سازد و در صف پنل شمارنده‌اش بالا می‌رود.

const optionalText = (max) =>
  z
    .union([z.string(), z.null(), z.undefined()])
    .transform((value) => {
      const cleaned = value ? sanitizePlainText(value) : ''
      return cleaned ? cleaned : null
    })
    .refine((value) => value === null || value.length <= max, `حداکثر ${max} نویسه مجاز است`)
    .default(null)

const optionalEmail = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((value) => {
    const trimmed = value ? value.trim() : ''
    return trimmed ? normalizeEmail(trimmed) : null
  })
  .refine(
    (value) =>
      value === null ||
      (value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)),
    'ایمیل معتبر نیست',
  )
  .default(null)

const reportSchema = z
  .object({
    targetType: z.enum(REPORT_TARGET_TYPES, { error: 'نوع محتوا معتبر نیست' }),
    targetId: z
      .union([z.string(), z.number()])
      .transform((value) => String(value).trim())
      .refine((value) => /^\d{1,18}$/.test(value) && BigInt(value) > 0n, 'شناسه محتوا معتبر نیست'),
    reason: z.enum(REPORT_REASONS, { error: 'دلیل گزارش را انتخاب کنید' }),
    details: optionalText(1000),
    reporterEmail: optionalEmail,
  })
  // فرم فقط همین پنج فیلد را می‌فرستد؛ کلید ناشناخته یعنی کلاینت ناهمخوان.
  .strict()

export async function contentReportsRoutes(app) {
  app.addHook('onSend', async (_request, reply) => {
    // گزارش خصوصی است و پاسخش نباید کش شود.
    reply.header('Cache-Control', 'no-store')
  })

  app.post(
    '/',
    {
      // ارسال عمومی؛ سقف پایین بر اساس IP جلوی اسپم صف رسیدگی را می‌گیرد.
      config: { rateLimit: { max: 5, timeWindow: '10 minutes', keyGenerator: ipRateLimitKey } },
    },
    async (request, reply) => {
      const data = parseBody(reportSchema, request.body)

      if (data.reason === 'other' && !data.details) {
        throw new HttpError(422, 'برای «سایر»، توضیح کوتاهی بنویسید', {
          code: 'validation_failed',
          fields: { details: 'توضیح دلیل گزارش لازم است' },
        })
      }

      await createContentReport(data)

      return reply.code(201).send({
        ok: true,
        message:
          'گزارش شما ثبت شد و در صف بررسی قرار گرفت. اگر ایمیل داده باشید، فقط در صورت نیاز برای توضیح بیشتر پیام می‌دهیم.',
      })
    },
  )
}
