import { z } from 'zod'
import { query } from '../../db/pool.js'
import { requireRole, requireStepUp } from '../../lib/authGuard.js'
import { recordAudit } from '../../lib/audit.js'
import { loadAllAppConfigs, SEMVER_PATTERN, updateAppConfig } from '../../lib/appVersion.js'
import {
  dispatchPushEventsBatch,
  enqueuePushEvent,
  getPushOverview,
  listPushEvents,
} from '../../lib/pushEvents.js'
import { parseBody, parseQuery } from '../../lib/queryParams.js'
import { sanitizePlainText } from '../../lib/sanitize.js'
import { nullableSlug } from './shared.js'

const pushEventsQuerySchema = z.object({
  channel: z.enum(['news', 'job', 'classified', 'all']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

const broadcastSchema = z
  .object({
    title: z
      .string()
      .transform((v) => sanitizePlainText(v))
      .refine((v) => v.length >= 2 && v.length <= 160, 'عنوان اعلان باید بین ۲ و ۱۶۰ نویسه باشد'),
    body: z
      .string()
      .transform((v) => sanitizePlainText(v))
      .refine((v) => v.length >= 2 && v.length <= 400, 'متن اعلان باید بین ۲ و ۴۰۰ نویسه باشد'),
    channel: z.enum(['all', 'news', 'job', 'classified']).default('news'),
    categorySlug: nullableSlug.optional().default(null),
    targetUrl: z
      .string()
      .trim()
      .regex(/^\/(?!\/)[A-Za-z0-9_./?&=%-]*$/, 'نشانی مقصد باید مسیر داخلی باشد (شروع با /)')
      .refine((value) => {
        const pathOnly = value.split(/[?#]/, 1)[0]
        return !(
          /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(pathOnly) || /%2f%2f|%5c/i.test(pathOnly)
        )
      }, 'نشانی مقصد معتبر نیست')
      .default('/news'),
  })
  .strict()

const nullableConfigText = (max) =>
  z
    .union([z.string(), z.null()])
    .transform((value) => (value === null ? null : sanitizePlainText(value) || null))
    .refine((value) => value === null || value.length <= max, `حداکثر ${max} نویسه مجاز است`)

const appConfigPatchSchema = z
  .object({
    minSupportedVersion: z
      .string()
      .trim()
      .regex(SEMVER_PATTERN, 'فرمت نسخه باید X.Y.Z باشد')
      .optional(),
    latestVersion: z
      .string()
      .trim()
      .regex(SEMVER_PATTERN, 'فرمت نسخه باید X.Y.Z باشد')
      .optional(),
    storeUrl: z
      .union([z.string(), z.null()])
      .transform((value) => (value === null ? null : value.trim() || null))
      .optional(),
    updateMessage: nullableConfigText(300).optional(),
    maintenance: z.boolean().optional(),
    maintenanceMessage: nullableConfigText(300).optional(),
  })
  .strict()

export function registerAdminPushAndConfigRoutes(app) {
  app.get('/push/overview', async () => getPushOverview())

  app.get('/push/events', async (request) => {
    const q = parseQuery(pushEventsQuerySchema, request.query)
    return listPushEvents(q)
  })

  app.post(
    '/push/broadcast',
    { preHandler: requireStepUp(), config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } },
    async (request, reply) => {
      const data = parseBody(broadcastSchema, request.body)
      const event = await enqueuePushEvent(
        { query },
        {
          entityType: 'broadcast',
          entityId: null,
          triggerKind: 'broadcast',
          channel: data.channel,
          categorySlug: data.channel === 'all' ? null : data.categorySlug,
          pushScope: data.channel === 'all' ? 'all' : data.categorySlug ? 'category' : 'urgent',
          title: data.title,
          body: data.body,
          targetUrl: data.targetUrl,
          createdByAdminId: request.authUser?.id ?? null,
        },
      )

      const dispatch = await dispatchPushEventsBatch({ logger: request.log, maxBatches: 2 })
      await recordAudit({
        request,
        action: 'push.broadcast',
        entityType: 'push',
        entityId: event?.id ?? null,
        after: { channel: data.channel, title: data.title, targetUrl: data.targetUrl },
      })

      return reply.code(201).send({ event, dispatch })
    },
  )

  app.get('/app-config', { preHandler: requireRole('admin') }, async () => {
    const map = await loadAllAppConfigs({ bypassCache: true })
    return { items: [map.ios, map.android] }
  })

  app.patch(
    '/app-config/:platform',
    { preHandler: [requireRole('admin'), requireStepUp()] },
    async (request) => {
      const platform = String(request.params?.platform ?? '').trim().toLowerCase()
      const patch = parseBody(appConfigPatchSchema, request.body)
      const before = await loadAllAppConfigs({ bypassCache: true })
      const updated = await updateAppConfig(platform, patch, request.authUser?.id ?? null)

      await recordAudit({
        request,
        action: 'app_config.update',
        entityType: 'app_config',
        entityId: null,
        before: before[platform] ?? null,
        after: updated,
      })

      return updated
    },
  )
}
