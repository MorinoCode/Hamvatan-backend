import { z } from 'zod'
import { config } from '../config.js'
import { HttpError } from '../lib/httpError.js'
import { parseBody, SLUG_PATTERN } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import { EMAIL_PATTERN, normalizeEmail, sanitizePlainText } from '../lib/sanitize.js'
import {
  createSavedAlert,
  enqueueSavedAlertWelcome,
  findCategoryLabel,
  getSavedAlert,
  unsubscribeSavedAlert,
} from '../lib/savedAlerts.js'

// هشدار جست‌وجوی ذخیره‌شده از سایت عمومی (بدون حساب کاربری).
//
// حریم خصوصی: پاسخ ثبت هیچ‌وقت توکن یا تأیید «این ایمیل قبلاً ثبت شده» را
// برنمی‌گرداند؛ متن پاسخ برای هر دو حالت یکسان است تا نشود وجود یک ایمیل را
// تست کرد. توکن فقط داخل ایمیل صاحب هشدار می‌رود.

const ALERT_TOKEN_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const subscribeSchema = z
  .object({
    email: z
      .string()
      .transform((value) => normalizeEmail(value))
      .refine(
        (value) => value.length >= 6 && value.length <= 254 && EMAIL_PATTERN.test(value),
        'ایمیل معتبر نیست',
      ),
    kind: z.enum(['job', 'classified'], { error: 'نوع آگهی معتبر نیست' }),
    categorySlug: z
      .union([z.string(), z.null(), z.undefined()])
      .transform((value) => {
        const slug = value ? sanitizePlainText(value) : ''
        return slug || null
      })
      .refine((value) => value === null || SLUG_PATTERN.test(value), 'دسته معتبر نیست')
      .default(null),
    q: z
      .union([z.string(), z.null(), z.undefined()])
      .transform((value) => {
        const text = value ? sanitizePlainText(value) : ''
        return text || null
      })
      .refine(
        (value) => value === null || (value.length >= 2 && value.length <= 60),
        'عبارت باید بین ۲ و ۶۰ نویسه باشد',
      )
      .default(null),
  })
  .strict()
  .refine((data) => data.categorySlug !== null || data.q !== null, {
    path: ['q'],
    message: 'دسته یا عبارت جست‌وجو را انتخاب کنید',
  })

function unprocessable(fields) {
  return new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}

export async function alertsRoutes(app) {
  app.addHook('onSend', async (_request, reply) => {
    // ایمیل و توکن داده خصوصی‌اند و نباید کش شوند.
    reply.header('Cache-Control', 'no-store')
  })

  app.post(
    '/',
    // ثبت عمومی؛ سقف پایین بر اساس IP جلوی دور زدن با حساب‌های یک‌بارمصرف را می‌گیرد.
    { config: { rateLimit: { max: 5, timeWindow: '10 minutes', keyGenerator: ipRateLimitKey } } },
    async (request, reply) => {
      const data = parseBody(subscribeSchema, request.body)

      const categoryLabel = data.categorySlug
        ? await findCategoryLabel(data.kind, data.categorySlug)
        : null
      if (data.categorySlug && !categoryLabel) {
        throw unprocessable({ categorySlug: 'این دسته وجود ندارد یا غیرفعال است' })
      }

      const { created, token } = await createSavedAlert({
        email: data.email,
        kind: data.kind,
        categorySlug: data.categorySlug,
        q: data.q,
      })

      // ایمیل تأیید/مدیریت فقط برای ردیف تازه؛ ثبت دوباره نباید به ابزار
      // اسپم برای پر کردن صندوق یک ایمیل تبدیل شود.
      if (created && token) {
        await enqueueSavedAlertWelcome({
          email: data.email,
          kind: data.kind,
          categoryLabel,
          q: data.q,
          token,
        })
      }

      // پاسخ یکنواخت: کد و بدنهٔ یکسان برای ردیف تازه و تکراری (بدون فیلد created).
      return reply.code(202).send({
        message:
          'اگر این فیلترها تازه باشند، هشدار فعال شد و لینک مدیریت/لغو به ایمیل شما می‌رود. هر آگهی تازهٔ منطبق، حداکثر یک ایمیل دوره‌ای می‌فرستد.',
      })
    },
  )

  // صفحهٔ مدیریت با همان توکن ایمیل؛ ایمیل ماسک‌شده برنمی‌گردد چون خود توکن
  // bearer است و فقط فیلترها/وضعیت لازم است.
  app.get(
    '/:token',
    { config: { rateLimit: { ...config.adRequests.statusRateLimit, keyGenerator: ipRateLimitKey } } },
    async (request) => {
      const token = String(request.params.token)
      if (!ALERT_TOKEN_PATTERN.test(token)) {
        throw new HttpError(404, 'این هشدار پیدا نشد', { code: 'not_found' })
      }
      const alert = await getSavedAlert(token)
      if (!alert) throw new HttpError(404, 'این هشدار پیدا نشد', { code: 'not_found' })
      return {
        kind: alert.kind,
        categorySlug: alert.categorySlug,
        categoryLabel: alert.categoryLabel ?? '',
        q: alert.q,
        status: alert.status,
        createdAt: alert.createdAt,
        lastNotifiedAt: alert.lastNotifiedAt,
      }
    },
  )

  // لغو با POST (نه GET): برخی کلاینت‌های ایمیل لینک‌ها را از پیش باز می‌کنند
  // و یک GET نمی‌تواند بی‌اجازه هشدار کسی را خاموش کند.
  app.post(
    '/:token/unsubscribe',
    { config: { rateLimit: { ...config.adRequests.statusRateLimit, keyGenerator: ipRateLimitKey } } },
    async (request) => {
      const token = String(request.params.token)
      if (!ALERT_TOKEN_PATTERN.test(token)) {
        throw new HttpError(404, 'این هشدار پیدا نشد', { code: 'not_found' })
      }
      const result = await unsubscribeSavedAlert(token)
      if (!result) throw new HttpError(404, 'این هشدار پیدا نشد', { code: 'not_found' })
      return { status: 'unsubscribed' }
    },
  )
}
