import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertProductionSecrets } from './lib/secrets.js'
import { parseTrustProxy } from './lib/trustProxy.js'

// همه‌ی متغیرهای محیطی فقط از این فایل خوانده می‌شوند.
// مقدار پیش‌فرض فقط برای محیط توسعه است؛ در تولید متغیرها اجباری می‌شوند.

function bool(value, fallback = false) {
  if (value === undefined || value === '') return fallback
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase())
}

function int(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

function list(value) {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, ''))
    .filter(Boolean)
}

// شمارنده‌ی rate limit: «memory» در هر پروسه مستقل است و «postgres» بین
// نمونه‌ها مشترک. مقدار ناشناخته با خطای صریح سرور را بالا نمی‌آورد.
function rateLimitDriver(value) {
  const driver = String(value ?? '')
    .trim()
    .toLowerCase()
  if (!driver) return 'memory'
  if (driver === 'memory' || driver === 'postgres') return driver
  throw new Error('RATE_LIMIT_STORE باید «memory» یا «postgres» باشد.')
}

const nodeEnv = process.env.NODE_ENV ?? 'development'
const isProduction = nodeEnv === 'production'
const appOrigin = (process.env.APP_ORIGIN ?? 'http://localhost:5173').replace(/\/+$/, '')
// پنل مدیریت اپ جداست (پورت ۵۱۷۴)؛ مبدأ جداگانه دارد تا CSRF/CORS درست بماند.
const adminOrigin = (process.env.ADMIN_ORIGIN ?? 'http://localhost:5174').replace(/\/+$/, '')

const developmentDefaults = {
  databaseUrl: 'postgres://postgres:postgres@127.0.0.1:5432/tillsamans',
}

const databaseUrl = process.env.DATABASE_URL ?? (isProduction ? '' : developmentDefaults.databaseUrl)

if (!databaseUrl) {
  throw new Error('DATABASE_URL تنظیم نشده است؛ اتصال به PostgreSQL ممکن نیست.')
}

// مبدأهای مجاز: فرانت‌اند، پنل مدیریت، خود API و هر مبدأی که در ALLOWED_ORIGINS آمده باشد.
// در توسعه، نسخه 127.0.0.1 هم پذیرفته می‌شود؛ در تولید فقط مبدأهای اعلام‌شده.
const port = int(process.env.PORT, 3000)
// PORT=0 در Node یعنی «یک پورت تصادفی انتخاب کن». در آن حالت APP_ORIGIN و
// ADMIN_ORIGIN هنوز به پورت پیش‌فرض اشاره می‌کنند، نشست/CSRF روی مبدأ دیگری
// ساخته می‌شود و همه‌چیز شبیه «سرور بالا نیست» دیده می‌شود؛ یک‌بار هم همین شد.
// (شل ابزارها گاهی PORT=0 صادر می‌کند و Node مقدار .env را override نمی‌کند.)
// خطای صریح بهتر از سرور ظاهراً سالم روی پورتی است که هیچ‌کس انتظار ندارد.
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error(
    `PORT=${process.env.PORT} معتبر نیست: پورت باید عددی بین ۱ و ۶۵۵۳۵ باشد. ` +
      'مقدار ۰ یعنی انتخاب پورت تصادفی و مبدأ/نشست پنل را می‌شکند؛ PORT را تنظیم کنید یا unset کنید.',
  )
}
// سایت روی ۵۱۸۰ و پنل روی ۵۱۷۴ است؛ ۵۱۷۳ فقط برای سازگاری با تست‌ها و
// چک‌اوت‌های قدیمی در توسعه پذیرفته می‌شود.
const loopbackOrigins = isProduction
  ? []
  : [
      `http://localhost:${port}`,
      `http://127.0.0.1:${port}`,
      'http://localhost:5180',
      'http://127.0.0.1:5180',
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'http://127.0.0.1:5174',
    ]

const allowedOrigins = [
  ...new Set([
    appOrigin,
    adminOrigin,
    ...loopbackOrigins,
    ...list(process.env.CAPACITOR_ORIGINS),
    ...list(process.env.ALLOWED_ORIGINS),
  ]),
]

// interval صف اعلان هم برای dispatcher و هم برای SLO سن صف استفاده می‌شود.
const notificationsIntervalMs = int(process.env.OUTBOX_INTERVAL_MS, 60_000)

export const config = {
  nodeEnv,
  isProduction,
  port,
  host: process.env.HOST ?? '127.0.0.1',
  databaseUrl,
  appOrigin,
  adminOrigin,
  allowedOrigins,
  // پشت پروکسی معکوس (Nginx) باید فهرست پروکسی‌های مورد اعتماد داده شود تا IP
  // واقعی کاربر برای rate limit خوانده شود. مقدار true عمداً رد می‌شود، چون
  // XFF جعلی را باور می‌کند و همه‌ی سقف‌های IP-محور را بی‌اثر می‌کند.
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY, { isProduction }),
  logLevel: process.env.LOG_LEVEL ?? (isProduction ? 'info' : 'debug'),
  // لاگ JSON در توسعه به‌صورت پیش‌فرض روی stdout است. اگر LOG_FILE بدهید،
  // همان JSON در فایل هم نوشته می‌شود؛ `frontend/server/verify-origin.mjs`
  // از همین فایل می‌شمارد که هر درخواست چند بار واقعاً به بک‌اند رسیده است.
  // در production خالی بماند (stdout برای جمع‌آوری لاگ کانتینر).
  logFile: process.env.LOG_FILE?.trim() ?? '',

  session: {
    cookieName: 'tillsamans_sid',
    // نشست ۳۰ روزه؛ توکن در کوکی HttpOnly است و در دیتابیس فقط hash آن ذخیره می‌شود.
    ttlDays: int(process.env.SESSION_TTL_DAYS, 30),
    // روی HTTPS در تولید قطعاً امن؛ در توسعه (http) خاموش.
    secureCookie: bool(process.env.COOKIE_SECURE, isProduction),
    // اگر فرانت و API روی دامنه‌های متفاوت باشند، این باید none + secure شود.
    sameSite: process.env.COOKIE_SAME_SITE ?? 'lax',
  },

  // تصاویر آگهی روی دیسک همین سرور ذخیره می‌شوند و از مسیر عمومی
  // `/api/media/ads/...` سرو می‌شوند (هم‌مبدأ با سایت و پنل از طریق پروکسی).
  uploads: {
    dir: process.env.UPLOAD_DIR
      ? path.resolve(process.env.UPLOAD_DIR)
      : fileURLToPath(new URL('../uploads', import.meta.url)),
    // مسیر عمومی که در فیلد image_url ذخیره می‌شود.
    publicPath: '/api/media/ads',
    maxBytes: int(process.env.UPLOAD_MAX_BYTES, 2 * 1024 * 1024),
    maxDimension: int(process.env.UPLOAD_MAX_DIMENSION, 4096),
    // کف عرض کاور خبر؛ همان تصویر در og:image و image sitemap می‌رود، پس
    // کوچک‌تر از این عملاً کم‌ارزش است (فقط مسیر آپلود خبر، نه آگهی/لوگو).
    minNewsImageWidth: int(process.env.UPLOAD_MIN_NEWS_WIDTH, 1200),
    // نردبان اندازه‌هایی که از هر تصویر آپلودی ساخته می‌شود (webp و avif هر دو
    // هنگام آپلود). عرض اصلی همیشه به فهرست اضافه می‌شود.
    variantWidths: (process.env.UPLOAD_VARIANT_WIDTHS ?? '64,128,256,320,480,640,960,1280,1920')
      .split(',')
      .map((value) => Number.parseInt(value.trim(), 10))
      .filter((value) => Number.isInteger(value) && value >= 16 && value <= 4096),
    // جمع‌آوری تصاویر بی‌ارجاع: فقط فایل‌هایی که از این مدت قدیمی‌ترند و هیچ
    // ردیفی به آن‌ها اشاره نمی‌کند حذف می‌شوند (آپلود در حال ثبت امن می‌ماند).
    gcMinAgeHours: int(process.env.UPLOAD_GC_MIN_AGE_HOURS, 24),
    gcIntervalMs: int(process.env.UPLOAD_GC_INTERVAL_MS, 6 * 60 * 60 * 1000),
    gcMaxDeletes: int(process.env.UPLOAD_GC_MAX_DELETES, 500),
    // پر شدن دیسک = قطع API و ابزار‌های نوشتن؛ پس قبل از آن هشدار می‌دهیم.
    diskAlertPercent: int(process.env.UPLOAD_DISK_ALERT_PERCENT, 90),
  },

  // یکپارچگی رویداد تبلیغ: نمایش/کلیک بدون احراز هویت ثبت می‌شود، پس
  // تکرار در پنجره‌ی کوتاه و سقف روزانه جلوی آلوده‌سازی گزارش را می‌گیرد.
  ads: {
    eventDedupWindowMinutes: int(process.env.AD_EVENT_DEDUP_WINDOW_MINUTES, 30),
    eventDailyCapPerCampaign: int(process.env.AD_EVENT_DAILY_CAP_PER_CAMPAIGN, 20000),
  },

  // چت محلی سایت: دانش از فایل و آمار از دیتابیس، بدون سرویس بیرونی. سقف
  // طول پیام و نرخ درخواست جلوی سوءاستفاده را می‌گیرد و کش تصویر محتوا از
  // تکرار کوئری با هر پیام جلوگیری می‌کند.
  chat: {
    maxMessageLength: Math.min(2000, Math.max(50, int(process.env.CHAT_MESSAGE_MAX_LENGTH, 500))),
    rateLimit: {
      max: Math.max(1, int(process.env.CHAT_RATE_MAX, 20)),
      timeWindow: process.env.CHAT_RATE_WINDOW ?? '1 minute',
    },
    snapshotCacheMs: Math.max(0, int(process.env.CHAT_SNAPSHOT_CACHE_MS, 60_000)),
  },

  // دریافت خبر از ایجنت خبرخوان/مترجم (بدون نشست پنل): کلید ثابت در هدر
  // X-Ingest-Key. بدون کلید، مسیر /api/ingest/news با ۵۰۳ بسته است.
  // از v2 هر ابزار کلید جدای خودش را از پنل (جدول news_ingest_clients) می‌گیرد؛
  // NEWS_INGEST_KEY فقط کلید قدیمی/پشتیبان است. خبر دریافتی پیش‌فرض «در انتظار
  // بازبینی» است مگر auto-publish ابزار روشن باشد.
  ingest: {
    key: process.env.NEWS_INGEST_KEY ?? '',
    // کلید env هم مثل یک ابزار است؛ پیش‌فرض بدون انتشار خودکار.
    envAutoPublish: bool(process.env.NEWS_INGEST_AUTO_PUBLISH, false),
    rateLimit: {
      max: int(process.env.NEWS_INGEST_RATE_MAX, 60),
      timeWindow: process.env.NEWS_INGEST_RATE_WINDOW ?? '1 minute',
    },
    // کاور خبر از نشانی منبع دانلود، به WebP تبدیل و در فضای ذخیره‌سازی
    // (R2/S3 یا دیسک محلی) گذاشته می‌شود؛ لینک نهایی در دیتابیس می‌نشیند.
    image: {
      maxBytes: int(process.env.NEWS_INGEST_IMAGE_MAX_BYTES, 10 * 1024 * 1024),
      timeoutMs: int(process.env.NEWS_INGEST_IMAGE_TIMEOUT_MS, 15_000),
      maxWidth: int(process.env.NEWS_INGEST_IMAGE_MAX_WIDTH, 1600),
      quality: int(process.env.NEWS_INGEST_IMAGE_QUALITY, 80),
    },
  },

  // فضای ذخیرهٔ تصویر بیرونی، سازگار با S3 (پیشنهاد: Cloudflare R2، ۱۰GB رایگان
  // و بدون هزینهٔ خروجی). اگر تنظیم نشود تصویر روی دیسک همین سرور می‌ماند.
  objectStorage: {
    endpoint: (process.env.S3_ENDPOINT ?? '').replace(/\/+$/, ''),
    region: process.env.S3_REGION || 'auto',
    bucket: process.env.S3_BUCKET ?? '',
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
    // نشانی عمومی باکت (دامنهٔ اختصاصی مثل https://media.hamvatan.se).
    publicBaseUrl: (process.env.S3_PUBLIC_BASE_URL ?? '').replace(/\/+$/, ''),
  },

  auth: {
    maxFailedLogins: int(process.env.AUTH_MAX_FAILED_LOGINS, 5),
    lockMinutes: int(process.env.AUTH_LOCK_MINUTES, 15),
    // قفل نمایی: هر پنج شکست بعدی دو برابر، سقف `AUTH_MAX_LOCK_MINUTES`.
    maxLockMinutes: int(process.env.AUTH_MAX_LOCK_MINUTES, 120),
    // تأخیر تدریجی پاسخ برای تلاش‌های پیاپی (میلی‌ثانیه).
    progressiveDelayMs: int(process.env.AUTH_PROGRESSIVE_DELAY_MS, 100),
    maxProgressiveDelayMs: int(process.env.AUTH_MAX_PROGRESSIVE_DELAY_MS, 1200),
    // نرخ‌های پیش‌فرض؛ قابل تنظیم بدون تغییر کد.
    signupRateLimit: { max: int(process.env.AUTH_SIGNUP_RATE_MAX, 3), timeWindow: process.env.AUTH_SIGNUP_RATE_WINDOW ?? '15 minutes' },
    loginRateLimit: { max: int(process.env.AUTH_LOGIN_RATE_MAX, 10), timeWindow: process.env.AUTH_LOGIN_RATE_WINDOW ?? '15 minutes' },
    twoFactorRateLimit: { max: int(process.env.AUTH_2FA_RATE_MAX, 12), timeWindow: process.env.AUTH_2FA_RATE_WINDOW ?? '15 minutes' },
    // بازیابی حساب: توکن یک‌بارمصرف (فقط hash در DB) و ایمیل از outbox.
    forgotPasswordRateLimit: {
      max: int(process.env.AUTH_FORGOT_RATE_MAX, 5),
      timeWindow: process.env.AUTH_FORGOT_RATE_WINDOW ?? '15 minutes',
    },
    resetPasswordRateLimit: {
      max: int(process.env.AUTH_RESET_RATE_MAX, 10),
      timeWindow: process.env.AUTH_RESET_RATE_WINDOW ?? '15 minutes',
    },
    verifyEmailRateLimit: {
      max: int(process.env.AUTH_VERIFY_RATE_MAX, 20),
      timeWindow: process.env.AUTH_VERIFY_RATE_WINDOW ?? '15 minutes',
    },
    // نقش‌های مدیریتی بدون 2FA فعال به پنل دسترسی ندارند. در تولید پیش‌فرض
    // روشن است؛ در تست/توسعه خاموش تا اجرای محلی و تست‌ها 2FA لازم نداشته باشند.
    requirePrivilegedTwoFactor: bool(process.env.AUTH_REQUIRE_PRIVILEGED_2FA, isProduction),
    // پنجره‌ی تأیید مجدد برای عملیات حساس (دقیقه).
    stepUpMinutes: int(process.env.AUTH_STEP_UP_MINUTES, 10),
    passwordResetTtlMinutes: int(process.env.AUTH_RESET_TOKEN_TTL_MINUTES, 30),
    emailVerificationTtlMinutes: int(process.env.AUTH_VERIFY_TOKEN_TTL_MINUTES, 24 * 60),
    // حداقل فاصله بین دو ایمیل هم‌نوع برای یک حساب؛ جلوی بمباران صندوق را می‌گیرد.
    accountTokenMinIntervalSeconds: int(process.env.AUTH_TOKEN_MIN_INTERVAL_SECONDS, 60),
    // سقف سراسری برای کاربر وارد‌شده و برای IP ناشناس جداگانه است: صدها کاربرِ
    // یک اپراتور موبایل پشت CGNAT یک IP دارند و سقف ۳۰۰ در دقیقه برای همه‌شان
    // یعنی قطع سرویس؛ مهار سوءاستفاده به سقف‌های مسیرمحور سپرده شده است.
    globalRateLimit: {
      max: int(process.env.RATE_LIMIT_MAX, 300),
      anonymousMax: Math.max(1, int(process.env.RATE_LIMIT_ANON_MAX, 3000)),
      timeWindow: process.env.RATE_LIMIT_WINDOW ?? '1 minute',
    },
  },

  // سقف‌های مسیرمحور برای مسیرهایی که هزینه‌ی محسوس دارند (نوشتن روی دیسک،
  // aggregate سنگین). هر مسیر با config.rateLimit خودش یک store مستقل دارد، پس
  // خرج‌شدن سهمیه‌ی یک مسیر سهمیه‌ی مسیر دیگر را کم نمی‌کند.
  rateLimits: {
    // آپلود تصویر از پنل (هر فایل تا ۲ مگابایت روی دیسک).
    panelUpload: {
      max: int(process.env.UPLOAD_RATE_MAX, 30),
      timeWindow: process.env.UPLOAD_RATE_WINDOW ?? '10 minutes',
    },
    // آپلود عمومی تصویر درخواست تبلیغ (بدون گارد، پس سقف پایین‌تر).
    publicUpload: {
      max: int(process.env.UPLOAD_PUBLIC_RATE_MAX, 20),
      timeWindow: process.env.UPLOAD_PUBLIC_RATE_WINDOW ?? '10 minutes',
    },
    // گزارش تبلیغات: چند aggregate روی پنجره تاریخ در هر درخواست.
    adReport: {
      max: int(process.env.AD_REPORT_RATE_MAX, 60),
      timeWindow: process.env.AD_REPORT_RATE_WINDOW ?? '1 minute',
    },
    // خروجی CSV همان گزارش را کامل می‌سازد؛ سقفش تنگ‌تر است.
    adReportExport: {
      max: int(process.env.AD_REPORT_EXPORT_RATE_MAX, 30),
      timeWindow: process.env.AD_REPORT_EXPORT_RATE_WINDOW ?? '1 minute',
    },
  },

  // شمارنده‌ی سقف نرخ: حافظه‌ی پروسه (پیش‌فرض) یا جدول مشترک دیتابیس برای
  // اجرای چند نمونه. کلید شمارنده از هویت کاربر یا IP ساخته می‌شود.
  rateLimitStore: {
    driver: rateLimitDriver(process.env.RATE_LIMIT_STORE),
    // در حالت postgres هر upsert یک «بلوک» از شمارنده را رزرو می‌کند و بقیه‌ی
    // درخواست‌های همان کلید از حافظه‌ی همان پروسه پاسخ می‌گیرند؛ یعنی یک نوشتن
    // در DB به‌ازای هر `chunkSize` درخواست، نه هر درخواست. بدترین خطا: تا
    // chunkSize-1 شمارش اضافی (به سمت سخت‌گیری، نه دور زدن سقف).
    chunkSize: Math.max(1, int(process.env.RATE_LIMIT_CHUNK, 20)),
  },

  // محافظ گزارش‌های سنگین: سقف هم‌زمانی، صف کوتاه، timeout کوئری و کش کوتاه.
  reports: {
    maxConcurrent: Math.max(1, int(process.env.REPORT_MAX_CONCURRENT, 2)),
    queueTimeoutMs: int(process.env.REPORT_QUEUE_TIMEOUT_MS, 2000),
    statementTimeoutMs: int(process.env.REPORT_STATEMENT_TIMEOUT_MS, 3000),
    cacheTtlMs: int(process.env.REPORT_CACHE_TTL_MS, 15000),
  },

  // متریک: خروجی Prometheus فقط با توکن (خالی = مسیر خاموش) و آستانه‌های هشدار
  // برای موج ۴۲۹ و تأخیر. پنجره‌ی هشدار ۴۲۹/min است.
  metrics: {
    token: process.env.METRICS_TOKEN?.trim() ?? '',
    windowMinutes: Math.max(1, int(process.env.METRICS_WINDOW_MINUTES, 5)),
    rateLimitAlertPerWindow: int(process.env.METRICS_RATE_LIMIT_ALERT_PER_WINDOW, 200),
    latencyAlertMs: int(process.env.METRICS_LATENCY_ALERT_MS, 1000),
    latencyAlertMinSamples: int(process.env.METRICS_LATENCY_ALERT_MIN_SAMPLES, 100),
    // یک منبع با این تعداد ۴۰۱/۴۰۳/۴۲۹ در پنجره = کاوش/brute force.
    securityBurstPerIp: int(process.env.METRICS_SECURITY_BURST_PER_IP, 20),
  },

  // صف اعلان‌های بازبینی. transport پیش‌فرض «log» است و چیزی ارسال نمی‌کند؛
  // برای ارسال واقعی باید transport دیگری وصل شود.
  notifications: {
    // resend: ارسال واقعی با یک POST به api.resend.com (بدون SDK).
    transport: ['log', 'noop', 'resend'].includes(process.env.OUTBOX_TRANSPORT ?? '')
      ? process.env.OUTBOX_TRANSPORT
      : 'log',
    // فقط برای OUTBOX_TRANSPORT=resend؛ از دامنهٔ تأییدشده در Resend استفاده کنید.
    resendApiKey: process.env.RESEND_API_KEY ?? '',
    mailFrom: process.env.MAIL_FROM ?? '',
    intervalMs: notificationsIntervalMs,
    batchSize: int(process.env.OUTBOX_BATCH_SIZE, 20),
    maxAttempts: int(process.env.OUTBOX_MAX_ATTEMPTS, 5),
    retryBaseMs: int(process.env.OUTBOX_RETRY_BASE_MS, 60_000),
  },

  // هشدار جست‌وجوی ذخیره‌شده: هر چند وقت یک بار آگهی‌های تازه با فیلترها
  // تطبیق داده شوند و حداکثر هر `minNotifyMinutes` یک ایمیل (digest) برود.
  savedAlerts: {
    intervalMs: int(process.env.SAVED_ALERTS_INTERVAL_MS, 10 * 60 * 1000),
    minNotifyMinutes: int(process.env.SAVED_ALERTS_MIN_MINUTES, 60),
    lookbackHours: int(process.env.SAVED_ALERTS_LOOKBACK_HOURS, 48),
    batchSize: int(process.env.SAVED_ALERTS_BATCH_SIZE, 50),
  },

  // پوش نوتیفیکیشن (Web Push VAPID + FCM برای اپ Capacitor iOS/Android).
  // بدون تنظیم کلیدها سرور با حالت dry-run (فقط لاگ بدون خطا) بالا می‌آید.
  push: {
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY?.trim() ?? '',
    vapidPrivateKey: process.env.VAPID_PRIVATE_KEY?.trim() ?? '',
    vapidSubject: process.env.VAPID_SUBJECT?.trim() || 'mailto:noreply@hamvatan.se',
    firebaseServiceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() ?? '',
    intervalMs: Math.max(5000, int(process.env.PUSH_DISPATCH_INTERVAL_MS, 30_000)),
    batchSize: Math.min(500, Math.max(10, int(process.env.PUSH_BATCH_SIZE, 250))),
    receiptRetentionDays: Math.max(7, int(process.env.PUSH_RECEIPT_RETENTION_DAYS, 30)),
  },

  // SLO سن صف: قدیمی‌ترین کار در انتظار اقدام تیم نباید از این مدت بیشتر بماند.
  // صف اعلان‌ها SLO جداگانه دارد و پیش‌فرضش دو برابر interval است (یعنی یک دوره
  // کامل dispatcher از دست رفته باشد، هشدار می‌دهد).
  slo: {
    queueAgeSeconds: int(process.env.QUEUE_AGE_SLO_SECONDS, 24 * 60 * 60),
    outboxAgeSeconds: int(
      process.env.OUTBOX_AGE_SLO_SECONDS,
      Math.round((notificationsIntervalMs / 1000) * 2),
    ),
  },

  // ظرفیت واگذاری تیم: هر بازبین حداکثر این تعداد کار باز (pending/needs_info)
  // را هم‌زمان در دست دارد. واگذاری دستی و واگذاری عادلانه هر دو این سقف را
  // رعایت می‌کنند تا کار روی یک نفر انبار نشود.
  team: {
    assignmentCapacity: Math.max(1, int(process.env.TEAM_ASSIGNMENT_CAPACITY, 10)),
  },

  // نرخ درخواست‌های عمومی مرتبط با درخواست تبلیغ.
  adRequests: {
    // پیگیری عمومی با توکن bearer است؛ سقف پایین‌تر از rate limit سراسری
    // جلوی شمارش/سوءاستفاده را می‌گیرد.
    statusRateLimit: {
      max: int(process.env.STATUS_RATE_MAX, 30),
      timeWindow: process.env.STATUS_RATE_WINDOW ?? '1 minute',
    },
  },

  // کارهای نگه‌داری دوره‌ای (انقضای آگهی‌ها و نگهداشت تاریخچه تغییرات).
  maintenance: {
    expiryIntervalMs: int(process.env.EXPIRY_SWEEP_INTERVAL_MS, 60 * 60 * 1000),
    auditRetentionDays: int(process.env.AUDIT_RETENTION_DAYS, 365),
    auditRetentionIntervalMs: int(process.env.AUDIT_RETENTION_INTERVAL_MS, 24 * 60 * 60 * 1000),
    // زمان‌بندی پایدار: هر چند وقت یک بار jobهای سررسیده از DB خوانده شوند و
    // چند ثانیه lease یک اجرا معتبر است (lease کمتر از ۱۰ ثانیه در SQL رد می‌شود).
    schedulerTickMs: int(process.env.SCHEDULER_TICK_MS, 15_000),
    schedulerLeaseSeconds: int(process.env.SCHEDULER_LEASE_SECONDS, 300),
    // rollup روزانه با جبران روزهای ازدست‌رفته (حداکثر ۳۱ روز) اجرا می‌شود.
    adRollupIntervalMs: int(process.env.AD_ROLLUP_INTERVAL_MS, 24 * 60 * 60 * 1000),
    // ساخت پارتیشن آینده + حذف ماه‌های قدیمی‌تر از بازه نگهداشت.
    partitionIntervalMs: int(process.env.PARTITION_INTERVAL_MS, 24 * 60 * 60 * 1000),
    partitionMonthsAhead: int(process.env.AD_PARTITION_MONTHS_AHEAD, 3),
    adEventRetentionDays: int(process.env.AD_EVENT_RETENTION_DAYS, 180),
    // آمار جست‌وجو برای تحلیل شکاف محتوا نگه داشته می‌شود؛ بعد از این بازه
    // فقط حجم و متن عبارت‌های قدیمی می‌ماند و ارزش تحلیلی ندارد.
    searchStatsRetentionDays: int(process.env.SEARCH_STATS_RETENTION_DAYS, 90),
    searchStatsRetentionIntervalMs: int(
      process.env.SEARCH_STATS_RETENTION_INTERVAL_MS,
      24 * 60 * 60 * 1000,
    ),
  },
}

// در تولید با اعتبار پیش‌فرض DB، مبدأ غیر HTTPS یا کوکی ناامن بالا نمی‌آید؛
// پیام دقیقاً می‌گوید کدام متغیر را اصلاح کنید (بدون چاپ مقدار).
assertProductionSecrets({
  isProduction,
  databaseUrl,
  appOrigin,
  adminOrigin,
  cookieSecure: config.session.secureCookie,
})
