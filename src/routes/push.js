import { z } from 'zod'
import { config } from '../config.js'
import { HttpError } from '../lib/httpError.js'
import { parseBody, SLUG_PATTERN } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import { isAllowedWebPushEndpoint } from '../lib/pushTransport.js'
import { sanitizePlainText } from '../lib/sanitize.js'
import {
  deactivatePushSubscription,
  updatePushPreferences,
  upsertPushSubscription,
} from '../lib/pushSubscriptions.js'

const webSubscriptionSchema = z
  .object({
    endpoint: z
      .string()
      .trim()
      .max(2048, 'نشانی اشتراک بیش از حد طولانی است')
      .url('نشانی اشتراک مرورگر معتبر نیست')
      .refine((url) => isAllowedWebPushEndpoint(url), 'نشانی سرویس پوش معتبر نیست'),
    keys: z.object({
      p256dh: z.string().trim().min(16).max(512),
      auth: z.string().trim().min(8).max(256),
    }),
  })
  .strict()

const preferenceItemSchema = z
  .object({
    channel: z.enum(['news', 'job', 'classified']),
    categorySlug: z
      .union([z.string(), z.null(), z.undefined()])
      .transform((value) => {
        const clean = value ? sanitizePlainText(value) : ''
        return clean || null
      })
      .refine((value) => value === null || SLUG_PATTERN.test(value), 'دسته معتبر نیست')
      .default(null),
    citySlug: z
      .union([z.string(), z.null(), z.undefined()])
      .transform((value) => {
        const clean = value ? sanitizePlainText(value) : ''
        return clean || null
      })
      .refine((value) => value === null || SLUG_PATTERN.test(value), 'شهر معتبر نیست')
      .default(null),
    q: z
      .union([z.string(), z.null(), z.undefined()])
      .transform((value) => {
        const clean = value ? sanitizePlainText(value) : ''
        return clean || null
      })
      .refine(
        (value) => value === null || (value.length >= 2 && value.length <= 60),
        'عبارت جست‌وجو باید بین ۲ و ۶۰ نویسه باشد',
      )
      .default(null),
    isEnabled: z.boolean().default(true),
  })
  .strict()

const subscribeSchema = z
  .object({
    platform: z.enum(['web', 'android', 'ios']),
    deviceToken: z.string().trim().min(16).max(2048).optional(),
    webSubscription: webSubscriptionSchema.optional(),
    manageSecret: z.string().trim().min(16).max(128).optional(),
    preferences: z.array(preferenceItemSchema).min(1).max(30),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.platform === 'web' && !data.webSubscription) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['webSubscription'],
        message: 'اطلاعات اشتراک Web Push الزامی است',
      })
    }
    if ((data.platform === 'android' || data.platform === 'ios') && !data.deviceToken) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['deviceToken'],
        message: 'توکن FCM دستگاه الزامی است',
      })
    }
  })

const updatePrefsSchema = z
  .object({
    subscriptionId: z.string().regex(/^\d{1,18}$/, 'شناسهٔ اشتراک نامعتبر است'),
    manageSecret: z.string().trim().min(16).max(128),
    preferences: z.array(preferenceItemSchema).min(1).max(30),
  })
  .strict()

const unsubscribeSchema = z
  .object({
    subscriptionId: z.string().regex(/^\d{1,18}$/, 'شناسهٔ اشتراک نامعتبر است'),
    manageSecret: z.string().trim().min(16).max(128),
    platform: z.enum(['web', 'android', 'ios']).optional(),
    deviceToken: z.string().trim().min(16).max(2048).optional(),
  })
  .strict()

/**
 * مسیرهای عمومی پوش نوتیفیکیشن برای وب‌اپ و اپ موبایل Capacitor.
 */
export async function pushRoutes(app) {
  app.get('/config', async (_request, reply) => {
    const webEnabled = Boolean(config.push.vapidPublicKey && config.push.vapidPrivateKey)
    const mobileEnabled = Boolean(config.push.firebaseServiceAccountJson)
    reply.header('Cache-Control', 'public, max-age=300')
    return {
      enabled: webEnabled || mobileEnabled,
      webEnabled,
      mobileEnabled,
      vapidPublicKey: webEnabled ? config.push.vapidPublicKey : null,
    }
  })

  app.post(
    '/subscribe',
    { config: { rateLimit: { max: 20, timeWindow: '10 minutes', keyGenerator: ipRateLimitKey } } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const body = parseBody(subscribeSchema, request.body)
      const webEnabled = Boolean(config.push.vapidPublicKey && config.push.vapidPrivateKey)
      const mobileEnabled = Boolean(config.push.firebaseServiceAccountJson)
      if (webEnabled || mobileEnabled) {
        if ((body.platform === 'web' && !webEnabled) || (body.platform !== 'web' && !mobileEnabled)) {
          throw new HttpError(422, 'این پلتفرم پوش در حال حاضر فعال نیست', { code: 'platform_disabled' })
        }
      }
      const result = await upsertPushSubscription({
        platform: body.platform,
        deviceToken: body.deviceToken,
        webSubscription: body.webSubscription,
        manageSecret: body.manageSecret,
        preferences: body.preferences,
        userId: request.authUser?.id ?? null,
      })
      return reply.code(200).send(result)
    },
  )

  app.patch(
    '/preferences',
    { config: { rateLimit: { max: 30, timeWindow: '10 minutes', keyGenerator: ipRateLimitKey } } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const body = parseBody(updatePrefsSchema, request.body)
      if (BigInt(body.subscriptionId) <= 0n) {
        throw new HttpError(422, 'شناسهٔ اشتراک نامعتبر است', { code: 'validation_failed' })
      }
      return updatePushPreferences({
        subscriptionId: body.subscriptionId,
        manageSecret: body.manageSecret,
        preferences: body.preferences,
        userId: request.authUser?.id ?? null,
      })
    },
  )

  app.post(
    '/unsubscribe',
    { config: { rateLimit: { max: 20, timeWindow: '10 minutes', keyGenerator: ipRateLimitKey } } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      const body = parseBody(unsubscribeSchema, request.body)
      if (BigInt(body.subscriptionId) <= 0n) {
        throw new HttpError(422, 'شناسهٔ اشتراک نامعتبر است', { code: 'validation_failed' })
      }
      return deactivatePushSubscription(body)
    },
  )
}
