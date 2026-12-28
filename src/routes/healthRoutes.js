import { config } from '../config.js'
import { pool } from '../db/pool.js'
import { collectReadiness, livenessPayload, sloAlertReport } from '../lib/health.js'
import { HttpError } from '../lib/httpError.js'
import { collectMetrics, metricsTokenMatches, prometheusText } from '../lib/metrics.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import { APP_VERSION } from '../lib/version.js'

export async function healthRoutes(
  api,
  { readinessProbe = collectReadiness, sloProbe = sloAlertReport } = {},
) {
  const hasValidMetricsToken = (request) => {
    if (!config.metrics.token) return false
    const authorization = String(request.headers.authorization ?? '')
    const provided = authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length).trim()
      : String(request.headers['x-metrics-token'] ?? '')
    return metricsTokenMatches(provided, config.metrics.token)
  }

  let cachedReadiness = null
  let cachedReadinessAt = 0
  let readinessInFlight = null
  const readHealthSnapshot = async () => {
    const useCache = config.isProduction && readinessProbe === collectReadiness
    if (useCache && cachedReadiness && Date.now() - cachedReadinessAt < 5000) {
      return cachedReadiness
    }
    if (useCache && readinessInFlight) return readinessInFlight
    const task = Promise.resolve(readinessProbe()).then(
      (payload) => {
        if (useCache) {
          cachedReadiness = payload
          cachedReadinessAt = Date.now()
        }
        readinessInFlight = null
        return payload
      },
      (err) => {
        readinessInFlight = null
        throw err
      },
    )
    if (useCache) readinessInFlight = task
    return task
  }

  // liveness به دیتابیس دست نمی‌زند: در قطعی DB هم پروسه «زنده» است.
  api.get('/health/live', async () => livenessPayload())

  const sendReadiness = async (request, reply) => {
    const payload = await readHealthSnapshot()
    const code = payload.status === 'ok' ? 200 : 503
    const detailed = !config.isProduction || hasValidMetricsToken(request)
    return reply
      .header('Cache-Control', 'no-store')
      .header('Vary', 'Authorization, X-Metrics-Token')
      .code(code)
      .send(detailed ? payload : { status: payload.status })
  }

  api.get(
    '/health/ready',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute', keyGenerator: ipRateLimitKey } } },
    sendReadiness,
  )

  // سازگاری عقب‌رو: همان readiness با کد وضعیت متناظر.
  api.get(
    '/health',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute', keyGenerator: ipRateLimitKey } } },
    sendReadiness,
  )

  // هشدار SLO جدا از readiness است: در تولید فقط با METRICS_TOKEN در دسترس است.
  api.get(
    '/health/slo',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute', keyGenerator: ipRateLimitKey } } },
    async (request, reply) => {
      const allowed = config.isProduction
        ? hasValidMetricsToken(request)
        : !config.metrics.token || hasValidMetricsToken(request)
      if (!allowed) {
        throw new HttpError(404, 'مسیر یافت نشد', { code: 'not_found' })
      }
      const report = sloProbe(await readHealthSnapshot())
      return reply
        .header('Cache-Control', 'no-store')
        .header('Vary', 'Authorization, X-Metrics-Token')
        .code(report.status === 'ok' ? 200 : 503)
        .send(report)
    },
  )

  // خروجی متریک برای scrape (Prometheus).
  api.get(
    '/metrics',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute', keyGenerator: ipRateLimitKey } } },
    async (request, reply) => {
      if (!config.metrics.token) {
        throw new HttpError(404, 'مسیر یافت نشد', { code: 'not_found' })
      }

      if (!hasValidMetricsToken(request)) {
        throw new HttpError(401, 'توکن متریک نامعتبر است', { code: 'unauthorized' })
      }

      const body = prometheusText(collectMetrics(), {
        version: APP_VERSION,
        pool: {
          total: pool.totalCount,
          idle: pool.idleCount,
          waiting: pool.waitingCount,
        },
      })

      return reply
        .type('text/plain; version=0.0.4; charset=utf-8')
        .header('Cache-Control', 'no-store')
        .send(body)
    },
  )
}
