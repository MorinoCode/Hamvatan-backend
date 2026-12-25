import { z } from 'zod'
import { evaluateAppVersion, getAppConfig, SEMVER_PATTERN } from '../lib/appVersion.js'
import { parseQuery, pickString } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'

const appConfigQuerySchema = z.object({
  platform: z.enum(['ios', 'android']),
  version: z.string().trim().regex(SEMVER_PATTERN, 'فرمت نسخه باید X.Y.Z باشد').optional(),
})

/**
 * پیکربندی عمومی نسخهٔ اپلیکیشن‌های موبایل (iOS / Android).
 * بدون کش تا تغییر minSupportedVersion یا maintenance در پنل بلافاصله اعمال شود.
 */
export async function appConfigRoutes(app) {
  app.get(
    '/',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute', keyGenerator: ipRateLimitKey } } },
    async (request, reply) => {
      const { platform, version } = parseQuery(appConfigQuerySchema, {
        platform: pickString(request.query.platform)?.toLowerCase(),
        version: pickString(request.query.version),
      })

      const config = await getAppConfig(platform)
      const updateStatus = evaluateAppVersion(config, version)

      reply.header('Cache-Control', 'no-store')
      return {
        platform: config.platform,
        clientVersion: version ?? null,
        minSupportedVersion: config.minSupportedVersion,
        latestVersion: config.latestVersion,
        updateStatus,
        storeUrl: config.storeUrl,
        updateMessage: config.updateMessage,
        maintenance: config.maintenance,
        maintenanceMessage: config.maintenanceMessage,
        updatedAt: config.updatedAt,
      }
    },
  )
}
