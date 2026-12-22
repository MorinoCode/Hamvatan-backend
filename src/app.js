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
import { CSRF_COOKIE, CSRF_HEADER, createCsrfToken, isCrossSiteRequest } from './lib/csrf.js'
import { rateLimitKey } from './lib/rateLimitKey.js'
import { PostgresRateLimitStore } from './lib/rateLimitStore.js'
import { maskRequestUrl, redactSecrets } from './lib/secrets.js'
import { attachSession } from './lib/session.js'
import { APP_VERSION } from './lib/version.js'
import { adRequestsRoutes } from './routes/adRequests.js'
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
    allowedHeaders: ['Content-Type', CSRF_HEADER],
    maxAge: 600,
  })

  // لایه دوم ضد CSRF: هر درخواست تغییردهنده وضعیت باید از مبدأ مجاز آمده باشد.
  // لایه سوم: مرورگر برای درخواست از سایت دیگر `Sec-Fetch-Site: cross-site`
  // می‌فرستد (جعل‌شدنی نیست)؛ حتی اگر allowlist مبدأ روزی اشتباه شود، این می‌گیرد.
  app.addHook('onRequest', async (request) => {
    if (SAFE_METHODS.has(request.method)) return
    if (isCrossSiteRequest(request.headers['sec-fetch-site'])) {
      throw new HttpError(403, 'درخواست از سایت دیگر مجاز نیست', { code: 'cross_site_blocked' })
    }
    if (!isOriginAllowed(request.headers.origin)) {
      throw new HttpError(403, 'مبدأ درخواست مجاز نیست', { code: 'origin_not_allowed' })
    }
  })

  // شناسه کاربر از کوکی HttpOnly خوانده می‌شود (هیچ توکنی در localStorage نیست).
  app.decorateRequest('authUser', null)
  app.decorateRequest('sessionTokenHash', null)
  app.addHook('onRequest', async (request, reply) => {
    await attachSession(request, reply)

    // توکن double-submit: کوکی خواندنی برای پنل؛ هدرش را کلاینت می‌فرستد.
    // فقط روی /auth/me صادر می‌شود (تماس اول پنل) تا بقیه‌ی پاسخ‌ها کوکی
    // اضافه نگیرند و ترتیب set-cookie عوض نشود.
    const isMeEndpoint = request.url.split('?')[0].endsWith('/auth/me')
    if (isMeEndpoint && !request.cookies?.[CSRF_COOKIE]) {
      reply.setCookie(CSRF_COOKIE, createCsrfToken(), {
        path: '/',
        sameSite: 'lax',
        httpOnly: false,
        secure: config.isProduction,
        maxAge: 12 * 60 * 60,
      })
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
      // liveness به دیتابیس دست نمی‌زند: در قطعی DB هم پروسه «زنده» است.
      api.get('/health/live', async () => livenessPayload())

      api.get('/health/ready', async (_request, reply) => {
        const payload = await readinessProbe()
        return reply.code(payload.status === 'ok' ? 200 : 503).send(payload)
      })

      // سازگاری عقب‌رو: همان readiness با کد وضعیت متناظر.
      api.get('/health', async (_request, reply) => {
        const payload = await readinessProbe()
        return reply.code(payload.status === 'ok' ? 200 : 503).send(payload)
      })

      // هشدار SLO جدا از readiness است: عبور از SLO صف، سرویس را «ناآماده»
      // نمی‌کند ولی مانیتور باید ۵۰۳ را صفحه‌بندی کند (body شامل alertها است).
      api.get('/health/slo', async (_request, reply) => {
        const report = sloProbe(await readinessProbe())
        return reply.code(report.status === 'ok' ? 200 : 503).send(report)
      })

      // خروجی متریک برای scrape (Prometheus). بدون METRICS_TOKEN مسیر وجود
      // ندارد (۴۰۴)؛ با توکن اشتباه ۴۰۱ و بدنه‌ی هیچ داده‌ای برنمی‌گرداند.
      api.get('/metrics', async (request, reply) => {
        if (!config.metrics.token) {
          throw new HttpError(404, 'مسیر یافت نشد', { code: 'not_found' })
        }

        const authorization = String(request.headers.authorization ?? '')
        const provided = authorization.startsWith('Bearer ')
          ? authorization.slice('Bearer '.length).trim()
          : String(request.headers['x-metrics-token'] ?? '')

        if (!metricsTokenMatches(provided, config.metrics.token)) {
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
      })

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
