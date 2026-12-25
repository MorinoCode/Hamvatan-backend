import Fastify from 'fastify'
import compress from '@fastify/compress'
import cookie from '@fastify/cookie'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import multipart from '@fastify/multipart'
import rateLimit from '@fastify/rate-limit'
import { config } from './config.js'
import { pool, query } from './db/pool.js'
import { addConditionalGetHook } from './lib/conditionalGet.js'
import { collectReadiness, livenessPayload, sloAlertReport } from './lib/health.js'
import { HttpError } from './lib/httpError.js'
import {
  collectMetrics,
  metricsTokenMatches,
  prometheusText,
  hashClientIp,
  recordRateLimited,
  recordRequest,
  recordSecurityEvent,
} from './lib/metrics.js'
import { isOriginAllowed } from './lib/origin.js'
import {
  CSRF_COOKIE,
  CSRF_HEADER,
  createCsrfToken,
  csrfCookieOptions,
  csrfTokenIsValid,
  isBoundCsrfToken,
  isCrossSiteRequest,
} from './lib/csrf.js'
import { ipRateLimitKey, rateLimitKey } from './lib/rateLimitKey.js'
import { PostgresRateLimitStore } from './lib/rateLimitStore.js'
import { maskRequestUrl, redactSecrets } from './lib/secrets.js'
import { attachSession } from './lib/session.js'
import { APP_VERSION } from './lib/version.js'
import { evaluateAppVersion, getAppConfig } from './lib/appVersion.js'
import { adRequestsRoutes } from './routes/adRequests.js'
import { appConfigRoutes } from './routes/appConfig.js'
import { alertsRoutes } from './routes/alerts.js'
import { adReportsRoutes } from './routes/adReports.js'
import { adminRoutes } from './routes/admin.js'
import { adsRoutes } from './routes/ads.js'
import { authRoutes } from './routes/auth.js'
import { businessesRoutes } from './routes/businesses.js'
import { chatRoutes } from './routes/chat.js'
import { classifiedsRoutes } from './routes/classifieds.js'
import { jobsRoutes } from './routes/jobs.js'
import { mediaRoutes } from './routes/media.js'
import { newsRoutes } from './routes/news.js'
import { newsIngestRoutes } from './routes/newsIngest.js'
import { contentReportsRoutes } from './routes/contentReports.js'
import { pushRoutes } from './routes/push.js'
import { sitemapRoutes } from './routes/sitemap.js'
import { taxonomyRoutes } from './routes/taxonomy.js'

// serializerهای لاگ جدا شده‌اند تا بدون ساختن نمونهٔ لاگ‌دار هم قابل تست باشند.
export function logSerializers() {
  return {
    req(request) {
      return {
        method: request.method,
        url: maskRequestUrl(request.url),
        host: request.host,
        remoteAddress: request.ip,
      }
    },
    err(error) {
      return {
        type: error.name,
        message: redactSecrets(error.message),
        // خطاهای غیر-Error (یا Errorهای بدون stack) نباید serializer را بشکنند.
        stack: redactSecrets(error.stack ?? ''),
      }
    },
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

const RATE_LIMITED_MESSAGE = 'تعداد درخواست‌ها بیش از حد مجاز است؛ چند دقیقه بعد تلاش کنید.'

// پروب‌های سلامت تزریق‌پذیرند تا مسیرهای 503 (DB/صف خراب) بدون شکستن
// دیتابیس واقعی قابل تست باشند؛ پیش‌فرض همان اجرای واقعی است.
export async function buildApp({ logger = true, readinessProbe = collectReadiness, sloProbe = sloAlertReport } = {}) {
  const app = Fastify({
    logger:
      logger === true
        ? {
            level: config.logLevel,
            // Fastify همین را به `pino.destination(opts.file)` تبدیل می‌کند؛
            // بدون LOG_FILE لاگ مثل قبل فقط روی stdout می‌رود.
            ...(config.logFile ? { file: config.logFile } : {}),
            // هیچ‌وقت کوکی/رمز/توکن در لاگ نیاید؛ ست‌کوکی و کد دومرحله‌ای هم
            // جزو همین فهرست‌اند. توکن مسیر (status/:token) در serializer ماسک
            // می‌شود چون redact فقط مسیرهای مشخص را پوشش می‌دهد.
            redact: {
              paths: [
                'req.headers.cookie',
                'req.headers.authorization',
                'req.headers["x-api-key"]',
                'req.headers["x-ingest-key"]',
                'req.headers["x-metrics-token"]',
                'res.headers["set-cookie"]',
                'req.body.password',
                'req.body.confirmPassword',
                'req.body.code',
                'req.body.challengeToken',
                'req.body.totp_secret',
              ],
              censor: '[redacted]',
            },
            serializers: logSerializers(),
          }
        : logger,
    trustProxy: config.trustProxy,
    // بدنه JSON کوچک نگه داشته می‌شود؛ تنها آپلود (تصویر آگهی) از مسیر
    // multipart می‌آید و سقف حجم خودش را دارد.
    bodyLimit: 32 * 1024,
  })

  await app.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-site' },
    referrerPolicy: { policy: 'no-referrer' },
  })

  // فشرده‌سازی پاسخ‌ها (br) گلوگاه اصلی حجم بود: فهرست اخبار/آگهی‌ها بدون
  // gzip چند برابر بایت منتقل می‌کرد. آستانه ۵۱۲ بایت است تا پاسخ‌های کوچک
  // (health و خطاها) بدون سربار فشرده‌سازی بروند. کیفیت brotli ۴ است (پیش‌فرض
  // پلاگین) تا هزینه‌ی CPU در هر درخواست معقول بماند.
  await app.register(compress, {
    global: true,
    threshold: 512,
    // ترتیب ثابت: zstd از Node 22.15 به بعد هست ولی روی Node 20 وجود ندارد؛
    // خروجی در همه‌ی نسخه‌ها باید یکسان باشد.
    encodings: ['br', 'gzip', 'deflate'],
  })

  // ETag + ۳۰۴ (بعد از compress ثبت می‌شود تا هوک روی بدنه‌ی اصلی اجرا شود).
  addConditionalGetHook(app)

  // فقط یک فایل در هر درخواست، فقط برای آپلود تصویر آگهی.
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

  // لایه دوم ضد CSRF: هر درخواست تغییردهنده وضعیت باید از مبدأ مجاز آمده باشد.
  // لایه سوم: مرورگر برای درخواست از سایت دیگر `Sec-Fetch-Site: cross-site`
  // می‌فرستد (جعل‌شدنی نیست)؛ همچنین فرم‌های قدیمی بدون Origin/Sec-Fetch-Site
  // با بررسی Referer و Content-Type کنترل می‌شوند.
  app.addHook('onRequest', async (request) => {
    if (SAFE_METHODS.has(request.method)) return
    if (isCrossSiteRequest(request.headers['sec-fetch-site'])) {
      throw new HttpError(403, 'درخواست از سایت دیگر مجاز نیست', { code: 'cross_site_blocked' })
    }
    if (!isOriginAllowed(request.headers.origin)) {
      throw new HttpError(403, 'مبدأ درخواست مجاز نیست', { code: 'origin_not_allowed' })
    }
    if (!request.headers.origin && request.headers.referer) {
      let refOrigin = ''
      try {
        refOrigin = new URL(request.headers.referer).origin
      } catch {
        throw new HttpError(403, 'مبدأ درخواست مجاز نیست', { code: 'origin_not_allowed' })
      }
      if (!isOriginAllowed(refOrigin)) {
        throw new HttpError(403, 'مبدأ درخواست مجاز نیست', { code: 'origin_not_allowed' })
      }
    }
  })

  // شناسه کاربر از کوکی HttpOnly خوانده می‌شود (هیچ توکنی در localStorage نیست).
  app.decorateRequest('authUser', null)
  app.decorateRequest('sessionTokenHash', null)
  app.addHook('onRequest', async (request, reply) => {
    const cleanPath = request.url.split('?')[0]
    if (cleanPath === '/api/health/live') {
      if (request.headers.cookie) {
        await attachSession(request, reply).catch(() => {})
      }
      return
    }

    await attachSession(request, reply)

    if (!SAFE_METHODS.has(request.method) && request.sessionTokenHash) {
      const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
      const isSimpleForm =
        contentType.startsWith('application/x-www-form-urlencoded') ||
        contentType.startsWith('text/plain')
      if (isSimpleForm && !csrfTokenIsValid(request)) {
        throw new HttpError(403, 'نشانهٔ امنیتی (CSRF) نامعتبر است؛ صفحه را تازه کنید', {
          code: 'csrf_token_invalid',
        })
      }
    }

    // توکن double-submit: کوکی خواندنی برای پنل؛ هدرش را کلاینت می‌فرستد.
    // روی /auth/me در صورت نبود یا ناهماهنگی با نشست فعلی صادر/چرخش می‌شود.
    if (cleanPath.endsWith('/auth/me')) {
      const existingCsrf = request.cookies?.[CSRF_COOKIE]
      const needsIssue =
        !existingCsrf ||
        (request.sessionTokenHash && !isBoundCsrfToken(existingCsrf, request.sessionTokenHash))
      if (needsIssue) {
        reply.setCookie(CSRF_COOKIE, createCsrfToken(request.sessionTokenHash), csrfCookieOptions())
      }
    }
  })

  // سقف سراسری بعد از هوک نشست ثبت می‌شود تا `request.authUser` اینجا پر باشد؛
  // کلید = هویت کاربر وارد‌شده، وگرنه IP (IPv6 روی /64). پیش از این انتقال،
  // هوک سقف زودتر از هوک نشست اجرا می‌شد و همه‌چیز عملاً IP‌محور بود.
  //
  // دو سقف جدا: کاربر وارد‌شده `RATE_LIMIT_MAX` (۳۰۰/min)، ترافیک ناشناس سقف
  // بالاتر `RATE_LIMIT_ANON_MAX` (۳۰۰۰/min) که یک IP مشترک CGNAT (هزاران کاربر
  // موبایل) را بدون نوشتن یک ردیف اضافه در DB قطع نکند. مهار سوءاستفاده‌ی
  // واقعی با سقف‌های مسیرمحورِ تنگ (`config.rateLimits`) و هشدار ۴۲۹ است.
  const { max: perUserMax, anonymousMax, timeWindow: rateLimitWindow } = config.auth.globalRateLimit
  // شمارنده‌ی مشترک (postgres) فقط برای استقرار چندنمونه‌ای لازم است؛ با خطای
  // دیتابیس، سقف رد نمی‌شود تا قطعی کوتاه DB کل API را ۵۰۰ نکند (لاگ می‌شود).
  const sharedRateLimitStore = config.rateLimitStore.driver === 'postgres'

  await app.register(rateLimit, {
    global: true,
    max: (request) => (request.authUser?.id ? perUserMax : anonymousMax),
    timeWindow: rateLimitWindow,
    keyGenerator: (request) => rateLimitKey(request),
    ...(sharedRateLimitStore ? { store: PostgresRateLimitStore, skipOnError: true } : {}),
    // statusCode اجباری است؛ بدون آن پاسخ rate limit به ۵۰۰ تبدیل می‌شود.
    errorResponseBuilder: () => ({ statusCode: 429, message: RATE_LIMITED_MESSAGE, code: 'rate_limited' }),
  })

  // متریک هر پاسخ: برچسب مسیر از الگوی route (نه URL خام) گرفته می‌شود تا
  // شناسه/توکن در برچسب‌ها نباشد.
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions?.url ?? 'unmatched'
    recordRequest({
      method: request.method,
      route,
      statusCode: reply.statusCode,
      durationMs: reply.elapsedTime,
    })
    if (reply.statusCode === 429) recordRateLimited({ route })

    // سیگنال کاوش: ۴۰۱/۴۰۳/۴۲۹ به تفکیک hash IP (IP خام جایی نمی‌رود).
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

    // هیچ مسیری در این سرویس از schema اعتبارسنجی Fastify استفاده نمی‌کند؛
    // اعتبارسنجی بدنه با zod داخل handlerهاست، پس error.validation هرگز ست نمی‌شود.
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

  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ message: 'مسیر یافت نشد', code: 'not_found' }))

  await app.register(
    async (api) => {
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
        const task = Promise.resolve(readinessProbe()).then((payload) => {
          if (useCache) {
            cachedReadiness = payload
            cachedReadinessAt = Date.now()
          }
          readinessInFlight = null
          return payload
        }, (err) => {
          readinessInFlight = null
          throw err
        })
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
          const allowed = config.isProduction ? hasValidMetricsToken(request) : !config.metrics.token || hasValidMetricsToken(request)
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

      // خروجی متریک برای scrape (Prometheus). بدون METRICS_TOKEN مسیر وجود
      // ندارد (۴۰۴)؛ با توکن اشتباه ۴۰۱ و بدنه‌ی هیچ داده‌ای برنمی‌گرداند.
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

      await api.register(appConfigRoutes, { prefix: '/app-config' })
      await api.register(authRoutes, { prefix: '/auth' })
      await api.register(newsRoutes, { prefix: '/news' })
      // دریافت خبر از ایجنت ترجمه (کلید ثابت در هدر، بدون نشست پنل).
      await api.register(newsIngestRoutes, { prefix: '/ingest' })
      await api.register(jobsRoutes, { prefix: '/jobs' })
      await api.register(classifiedsRoutes, { prefix: '/classifieds' })
      await api.register(businessesRoutes, { prefix: '/businesses' })
      // دادهٔ خام نقشهٔ سایت (slug + lastmod) برای سرور SSR؛ نه صفحه‌بندی، نه متن.
      await api.register(sitemapRoutes, { prefix: '/sitemap' })
      // رده‌بندی‌های عمومی برای فیلتر/لندینگ/فیلدها — کش ۵ دقیقه، SWR ۱ دقیقه.
      await api.register(taxonomyRoutes, { prefix: '/taxonomy' })
      await api.register(adsRoutes, { prefix: '/ads' })
      // دستیار محلی سایت؛ فقط داده‌ی عمومی و فایل دانش خود پروژه را می‌خواند.
      await api.register(chatRoutes, { prefix: '/chat' })
      // ثبت درخواست تبلیغ از سایت؛ تا تأیید مدیر منتشر نمی‌شود.
      await api.register(adRequestsRoutes, { prefix: '/ad-requests' })
      // هشدار جست‌وجوی ذخیره‌شده (بدون حساب کاربری، توکن داخل ایمیل).
      await api.register(alertsRoutes, { prefix: '/alerts' })
      // پوش نوتیفیکیشن (Web Push + Capacitor Mobile FCM).
      await api.register(pushRoutes, { prefix: '/push' })
      // گزارش عمومی و فقط‌خواندنی کمپین برای آگهی‌دهنده (توکن‌دار، بدون داده تماس).
      await api.register(adReportsRoutes, { prefix: '/ad-reports' })
      // گزارش تخلف محتوای عمومی (خبر/آگهی)؛ فقط ردیف گزارش می‌سازد.
      await api.register(contentReportsRoutes, { prefix: '/reports' })
      // آپلود تصویر آگهی (admin) + سرو عمومی همان فایل‌ها.
      await api.register(mediaRoutes)
      // پنل مدیریت (نقش admin) — کامل جدا از API عمومی، ولی همان دیتابیس.
      await api.register(adminRoutes, { prefix: '/admin' })

      // گیت نسخهٔ اپلیکیشن‌های موبایل: فقط وقتی کلاینت هدر X-App-Platform بفرستد
      // بررسی می‌شود (وب‌سایت و درخواست‌های بی‌هدر هیچ کوئری اضافه‌ای نمی‌سازند).
      const VERSION_GATE_EXEMPT = [
        '/api/app-config',
        '/api/health',
        '/api/metrics',
        '/api/media/',
        '/api/admin/',
      ]
      api.addHook('preHandler', async (request) => {
        const rawPlatform = String(request.headers['x-app-platform'] ?? '').trim().toLowerCase()
        if (rawPlatform !== 'ios' && rawPlatform !== 'android') return
        const cleanPath = String(request.url ?? '').split('?')[0]
        if (VERSION_GATE_EXEMPT.some((prefix) => cleanPath.startsWith(prefix))) return

        const clientVersion = String(request.headers['x-app-version'] ?? '').trim() || undefined
        const appCfg = await getAppConfig(rawPlatform)
        const status = evaluateAppVersion(appCfg, clientVersion)
        if (status === 'maintenance') {
          throw new HttpError(
            503,
            appCfg.maintenanceMessage || 'اپلیکیشن موقتاً در حال به‌روزرسانی است؛ کمی بعد تلاش کنید.',
            { code: 'maintenance', details: { platform: rawPlatform } },
          )
        }
        if (status === 'force') {
          throw new HttpError(
            426,
            appCfg.updateMessage || 'برای ادامهٔ استفاده از هم‌وطن، لطفاً اپلیکیشن را به‌روزرسانی کنید.',
            {
              code: 'upgrade_required',
              details: {
                platform: rawPlatform,
                minSupportedVersion: appCfg.minSupportedVersion,
                latestVersion: appCfg.latestVersion,
                storeUrl: appCfg.storeUrl,
              },
            },
          )
        }
      })

      // خزنده‌ها پاسخ‌های JSON/خصوصی API را ایندکس نکنند، ولی تصاویر عمومی سایت
      // (کاور خبر، لوگو، تصویر آگهی) برای og:image و image sitemap باز بمانند.
      const PUBLIC_MEDIA_PREFIX = /^\/api\/media\/(?:news|businesses|classifieds|ads)\//
      api.addHook('onSend', async (request, reply, payload) => {
        if (!PUBLIC_MEDIA_PREFIX.test(request.url)) {
          reply.header('X-Robots-Tag', 'noindex, nofollow')
        }
        return payload
      })
    },
    { prefix: '/api' },
  )

  // جدول رویداد تبلیغ پارتیشن ماهانه دارد؛ اگر پارتیشن این ماه نباشد، درج رویداد
  // خطا می‌دهد. یک بار در استارتاپ ساخته می‌شود (تابع idempotent است).
  app.addHook('onReady', async () => {
    try {
      await query('SELECT ensure_ad_event_partition(now()::date)')
    } catch (error) {
      app.log.warn({ err: error }, 'ساخت پارتیشن رویداد تبلیغ در استارتاپ ناموفق بود')
    }
  })

  return app
}
