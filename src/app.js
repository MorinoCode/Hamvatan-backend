import Fastify from 'fastify'
import compress from '@fastify/compress'
import cookie from '@fastify/cookie'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import multipart from '@fastify/multipart'
import rateLimit from '@fastify/rate-limit'
import { config } from './config.js'
import { query } from './db/pool.js'
import {
  logSerializers,
  registerApiRobotsHook,
  registerMobileVersionGate,
  registerSecurityHooks,
} from './lib/appHooks.js'
import { addConditionalGetHook } from './lib/conditionalGet.js'
import { CSRF_HEADER } from './lib/csrf.js'
import { collectReadiness, sloAlertReport } from './lib/health.js'
import { HttpError } from './lib/httpError.js'
import {
  hashClientIp,
  recordRateLimited,
  recordRequest,
  recordSecurityEvent,
} from './lib/metrics.js'
import { isOriginAllowed } from './lib/origin.js'
import { rateLimitKey } from './lib/rateLimitKey.js'
import { PostgresRateLimitStore } from './lib/rateLimitStore.js'
import { adRequestsRoutes } from './routes/adRequests.js'
import { appConfigRoutes } from './routes/appConfig.js'
import { alertsRoutes } from './routes/alerts.js'
import { adReportsRoutes } from './routes/adReports.js'
import { adminRoutes } from './routes/admin.js'
import { adsRoutes } from './routes/ads.js'
import { authRoutes } from './routes/auth.js'
import { bookmarksRoutes } from './routes/bookmarks.js'
import { businessesRoutes } from './routes/businesses.js'
import { chatRoutes } from './routes/chat.js'
import { classifiedsRoutes } from './routes/classifieds.js'
import { healthRoutes } from './routes/healthRoutes.js'
import { jobsRoutes } from './routes/jobs.js'
import { mediaRoutes } from './routes/media.js'
import { myListingsRoutes } from './routes/myListings.js'
import { newsRoutes } from './routes/news.js'
import { newsIngestRoutes } from './routes/newsIngest.js'
import { contentReportsRoutes } from './routes/contentReports.js'
import { pushRoutes } from './routes/push.js'
import { searchRoutes } from './routes/search.js'
import { sitemapRoutes } from './routes/sitemap.js'
import { taxonomyRoutes } from './routes/taxonomy.js'

export { logSerializers }

const RATE_LIMITED_MESSAGE = 'تعداد درخواست‌ها بیش از حد مجاز است؛ چند دقیقه بعد تلاش کنید.'

// پروب‌های سلامت تزریق‌پذیرند تا مسیرهای 503 (DB/صف خراب) بدون شکستن
// دیتابیس واقعی قابل تست باشند؛ پیش‌فرض همان اجرای واقعی است.
export async function buildApp({
  logger = true,
  readinessProbe = collectReadiness,
  sloProbe = sloAlertReport,
} = {}) {
  const app = Fastify({
    logger:
      logger === true
        ? {
            level: config.logLevel,
            ...(config.logFile ? { file: config.logFile } : {}),
            redact: {
              paths: [
                'req.headers.cookie',
                'req.headers.authorization',
                'req.headers["x-api-key"]',
                'req.headers["x-ingest-key"]',
                'req.headers["x-metrics-token"]',
                'req.headers["x-csrf-token"]',
                'res.headers["set-cookie"]',
                'req.body.password',
                'req.body.confirmPassword',
                'req.body.currentPassword',
                'req.body.newPassword',
                'req.body.code',
                'req.body.recoveryCode',
                'req.body.challengeToken',
                'req.body.totp_secret',
                'req.body.token',
                'req.body.idToken',
                'req.body.credential',
                'req.body.identityToken',
                'req.body.authorizationCode',
                'req.body.p256dh',
                'req.body.auth',
                'req.body.keys.p256dh',
                'req.body.keys.auth',
              ],
              censor: '[redacted]',
            },
            serializers: logSerializers(),
          }
        : logger,
    trustProxy: config.trustProxy,
    bodyLimit: 32 * 1024,
    connectionTimeout: 10_000,
    requestTimeout: 30_000,
    keepAliveTimeout: 5_000,
    routerOptions: { maxParamLength: 200 },
  })

  await app.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-site' },
    referrerPolicy: { policy: 'no-referrer' },
  })

  await app.register(compress, {
    global: true,
    threshold: 512,
    encodings: ['br', 'gzip', 'deflate'],
  })

  // ETag + ۳۰۴ (بعد از compress ثبت می‌شود تا هوک روی بدنه‌ی اصلی اجرا شود).
  addConditionalGetHook(app)

  await app.register(multipart, {
    limits: { fileSize: config.uploads.maxBytes, files: 1, fields: 0, parts: 1 },
  })

  await app.register(cookie)

  await app.register(cors, {
    credentials: true,
    origin(origin, callback) {
      if (isOriginAllowed(origin)) callback(null, origin ?? true)
      else callback(null, false)
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', CSRF_HEADER, 'X-App-Platform', 'X-App-Version'],
    maxAge: 600,
  })

  registerSecurityHooks(app)

  const { max: perUserMax, anonymousMax, timeWindow: rateLimitWindow } = config.auth.globalRateLimit
  const sharedRateLimitStore = config.rateLimitStore.driver === 'postgres'

  await app.register(rateLimit, {
    global: true,
    max: (request) => (request.authUser?.id ? perUserMax : anonymousMax),
    timeWindow: rateLimitWindow,
    keyGenerator: (request) => rateLimitKey(request),
    ...(sharedRateLimitStore ? { store: PostgresRateLimitStore, skipOnError: true } : {}),
    errorResponseBuilder: () => ({ statusCode: 429, message: RATE_LIMITED_MESSAGE, code: 'rate_limited' }),
  })

  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions?.url ?? 'unmatched'
    recordRequest({
      method: request.method,
      route,
      statusCode: reply.statusCode,
      durationMs: reply.elapsedTime,
    })
    if (reply.statusCode === 429) recordRateLimited({ route })

    if (reply.statusCode === 401 || reply.statusCode === 403 || reply.statusCode === 429) {
      recordSecurityEvent({ ipHash: hashClientIp(request.ip), statusCode: reply.statusCode })
    }
  })

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      if (error.headers) reply.headers(error.headers)
      return reply.code(error.statusCode).send({
        message: error.message,
        code: error.code,
        ...(error.fields ? { fields: error.fields } : {}),
        ...(error.details ? { details: error.details } : {}),
      })
    }

    if (error.statusCode === 429 || error.code === 'rate_limited' || error.code === 'FST_ERR_RATE_LIMIT') {
      return reply.code(429).send({ message: RATE_LIMITED_MESSAGE, code: 'rate_limited' })
    }

    /* c8 ignore next 3 */
    if (error.validation) {
      return reply.code(400).send({ message: 'درخواست معتبر نیست', code: 'bad_request' })
    }

    if (error.statusCode && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ message: error.message, code: 'bad_request' })
    }

    request.log.error({ err: error }, 'خطای پیش‌بینی‌نشده')
    return reply.code(500).send({ message: 'خطای سرور؛ کمی بعد تلاش کنید', code: 'server_error' })
  })

  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ message: 'مسیر یافت نشد', code: 'not_found' }),
  )

  await app.register(
    async (api) => {
      await healthRoutes(api, { readinessProbe, sloProbe })
      await api.register(appConfigRoutes, { prefix: '/app-config' })
      await api.register(authRoutes, { prefix: '/auth' })
      await api.register(newsRoutes, { prefix: '/news' })
      await api.register(newsIngestRoutes, { prefix: '/ingest' })
      await api.register(jobsRoutes, { prefix: '/jobs' })
      await api.register(classifiedsRoutes, { prefix: '/classifieds' })
      await api.register(myListingsRoutes, { prefix: '/my/listings' })
      await api.register(bookmarksRoutes, { prefix: '/bookmarks' })
      await api.register(businessesRoutes, { prefix: '/businesses' })
      await api.register(sitemapRoutes, { prefix: '/sitemap' })
      await api.register(taxonomyRoutes, { prefix: '/taxonomy' })
      await api.register(adsRoutes, { prefix: '/ads' })
      await api.register(chatRoutes, { prefix: '/chat' })
      await api.register(adRequestsRoutes, { prefix: '/ad-requests' })
      await api.register(alertsRoutes, { prefix: '/alerts' })
      await api.register(pushRoutes, { prefix: '/push' })
      await api.register(searchRoutes, { prefix: '/search' })
      await api.register(adReportsRoutes, { prefix: '/ad-reports' })
      await api.register(contentReportsRoutes, { prefix: '/reports' })
      await api.register(mediaRoutes)
      await api.register(adminRoutes, { prefix: '/admin' })

      registerMobileVersionGate(api)
      registerApiRobotsHook(api)
    },
    { prefix: '/api' },
  )

  app.addHook('onReady', async () => {
    try {
      await query('SELECT ensure_ad_event_partition(now()::date)')
    } catch (error) {
      app.log.warn({ err: error }, 'ساخت پارتیشن رویداد تبلیغ در استارتاپ ناموفق بود')
    }
  })

  return app
}
