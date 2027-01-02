import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildAllowedOrigins,
  deriveAppSecret,
  envBool,
  envInt,
  envList,
  parseRateLimitDriver,
  validatePort,
} from './lib/envParse.js'
import { assertProductionSecrets } from './lib/secrets.js'
import { parseTrustProxy } from './lib/trustProxy.js'

// همه‌ی متغیرهای محیطی فقط از این فایل خوانده می‌شوند.
// مقدار پیش‌فرض فقط برای محیط توسعه است؛ در تولید متغیرها اجباری می‌شوند.

const nodeEnv = process.env.NODE_ENV ?? 'development'
const isProduction = nodeEnv === 'production'
const appOrigin = (process.env.APP_ORIGIN ?? 'http://localhost:5173').replace(/\/+$/, '')
const adminOrigin = (process.env.ADMIN_ORIGIN ?? 'http://localhost:5174').replace(/\/+$/, '')

const developmentDefaults = {
  databaseUrl: 'postgres://postgres:postgres@127.0.0.1:5432/tillsamans',
}

const databaseUrl = process.env.DATABASE_URL ?? (isProduction ? '' : developmentDefaults.databaseUrl)

if (!databaseUrl) {
  throw new Error('DATABASE_URL تنظیم نشده است؛ اتصال به PostgreSQL ممکن نیست.')
}

const port = envInt(process.env.PORT, 3000)
validatePort(port, process.env.PORT)

const allowedOrigins = buildAllowedOrigins({
  isProduction,
  port,
  appOrigin,
  adminOrigin,
  capacitorOrigins: process.env.CAPACITOR_ORIGINS,
  extraOrigins: process.env.ALLOWED_ORIGINS,
})

const notificationsIntervalMs = envInt(process.env.OUTBOX_INTERVAL_MS, 60_000)

export const config = {
  nodeEnv,
  isProduction,
  port,
  host: process.env.HOST ?? '127.0.0.1',
  databaseUrl,
  db: {
    poolMax: Math.max(2, envInt(process.env.DB_POOL_MAX, 10)),
  },
  runScheduler: envBool(process.env.RUN_SCHEDULER, true),
  appOrigin,
  adminOrigin,
  allowedOrigins,
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY, { isProduction }),
  logLevel: process.env.LOG_LEVEL ?? (isProduction ? 'info' : 'debug'),
  logFile: process.env.LOG_FILE?.trim() ?? '',

  session: {
    cookieName: 'tillsamans_sid',
    ttlDays: envInt(process.env.SESSION_TTL_DAYS, 30),
    secureCookie: envBool(process.env.COOKIE_SECURE, isProduction),
    sameSite: process.env.COOKIE_SAME_SITE ?? 'lax',
  },

  uploads: {
    dir: process.env.UPLOAD_DIR
      ? path.resolve(process.env.UPLOAD_DIR)
      : fileURLToPath(new URL('../uploads', import.meta.url)),
    publicPath: '/api/media/ads',
    maxBytes: envInt(process.env.UPLOAD_MAX_BYTES, 2 * 1024 * 1024),
    maxDimension: envInt(process.env.UPLOAD_MAX_DIMENSION, 4096),
    minNewsImageWidth: envInt(process.env.UPLOAD_MIN_NEWS_WIDTH, 1200),
    variantWidths: (process.env.UPLOAD_VARIANT_WIDTHS ?? '64,128,256,320,480,640,960,1280,1920')
      .split(',')
      .map((value) => Number.parseInt(value.trim(), 10))
      .filter((value) => Number.isInteger(value) && value >= 16 && value <= 4096),
    gcMinAgeHours: envInt(process.env.UPLOAD_GC_MIN_AGE_HOURS, 24),
    gcIntervalMs: envInt(process.env.UPLOAD_GC_INTERVAL_MS, 6 * 60 * 60 * 1000),
    gcMaxDeletes: envInt(process.env.UPLOAD_GC_MAX_DELETES, 500),
    diskAlertPercent: envInt(process.env.UPLOAD_DISK_ALERT_PERCENT, 90),
  },

  ads: {
    eventDedupWindowMinutes: envInt(process.env.AD_EVENT_DEDUP_WINDOW_MINUTES, 30),
    eventDailyCapPerCampaign: envInt(process.env.AD_EVENT_DAILY_CAP_PER_CAMPAIGN, 20000),
    dedupeSecret: deriveAppSecret(process.env.AD_DEDUPE_SECRET, 'hamvatan:ad-dedupe-v1', [
      process.env.AUTH_TOTP_SECRET,
      process.env.JWT_SECRET,
      databaseUrl,
    ]),
  },

  chat: {
    maxMessageLength: Math.min(2000, Math.max(50, envInt(process.env.CHAT_MESSAGE_MAX_LENGTH, 500))),
    rateLimit: {
      max: Math.max(1, envInt(process.env.CHAT_RATE_MAX, 20)),
      timeWindow: process.env.CHAT_RATE_WINDOW ?? '1 minute',
    },
    snapshotCacheMs: Math.max(0, envInt(process.env.CHAT_SNAPSHOT_CACHE_MS, 60_000)),
  },

  ingest: {
    key: process.env.NEWS_INGEST_KEY ?? '',
    envAutoPublish: envBool(process.env.NEWS_INGEST_AUTO_PUBLISH, false),
    rateLimit: {
      max: envInt(process.env.NEWS_INGEST_RATE_MAX, 60),
      timeWindow: process.env.NEWS_INGEST_RATE_WINDOW ?? '1 minute',
    },
    image: {
      maxBytes: envInt(process.env.NEWS_INGEST_IMAGE_MAX_BYTES, 10 * 1024 * 1024),
      timeoutMs: envInt(process.env.NEWS_INGEST_IMAGE_TIMEOUT_MS, 15_000),
      maxWidth: envInt(process.env.NEWS_INGEST_IMAGE_MAX_WIDTH, 1600),
      quality: envInt(process.env.NEWS_INGEST_IMAGE_QUALITY, 80),
    },
  },

  objectStorage: {
    endpoint: (process.env.S3_ENDPOINT ?? '').replace(/\/+$/, ''),
    region: process.env.S3_REGION || 'auto',
    bucket: process.env.S3_BUCKET ?? '',
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
    publicBaseUrl: (process.env.S3_PUBLIC_BASE_URL ?? '').replace(/\/+$/, ''),
  },

  auth: {
    maxFailedLogins: envInt(process.env.AUTH_MAX_FAILED_LOGINS, 5),
    lockMinutes: envInt(process.env.AUTH_LOCK_MINUTES, 15),
    maxLockMinutes: envInt(process.env.AUTH_MAX_LOCK_MINUTES, 120),
    progressiveDelayMs: envInt(process.env.AUTH_PROGRESSIVE_DELAY_MS, 100),
    maxProgressiveDelayMs: envInt(process.env.AUTH_MAX_PROGRESSIVE_DELAY_MS, 1200),
    signupRateLimit: { max: envInt(process.env.AUTH_SIGNUP_RATE_MAX, 3), timeWindow: process.env.AUTH_SIGNUP_RATE_WINDOW ?? '15 minutes' },
    loginRateLimit: { max: envInt(process.env.AUTH_LOGIN_RATE_MAX, 10), timeWindow: process.env.AUTH_LOGIN_RATE_WINDOW ?? '15 minutes' },
    twoFactorRateLimit: { max: envInt(process.env.AUTH_2FA_RATE_MAX, 12), timeWindow: process.env.AUTH_2FA_RATE_WINDOW ?? '15 minutes' },
    forgotPasswordRateLimit: {
      max: envInt(process.env.AUTH_FORGOT_RATE_MAX, 5),
      timeWindow: process.env.AUTH_FORGOT_RATE_WINDOW ?? '15 minutes',
    },
    resetPasswordRateLimit: {
      max: envInt(process.env.AUTH_RESET_RATE_MAX, 10),
      timeWindow: process.env.AUTH_RESET_RATE_WINDOW ?? '15 minutes',
    },
    verifyEmailRateLimit: {
      max: envInt(process.env.AUTH_VERIFY_RATE_MAX, 20),
      timeWindow: process.env.AUTH_VERIFY_RATE_WINDOW ?? '15 minutes',
    },
    csrfSecret: deriveAppSecret(process.env.CSRF_SECRET, 'hamvatan:csrf-v1', [
      process.env.AUTH_TOTP_SECRET,
      process.env.JWT_SECRET,
      databaseUrl,
    ]),
    totpEncryptionKey: deriveAppSecret(process.env.TOTP_ENCRYPTION_KEY, 'hamvatan:totp-enc-v1', [
      process.env.CSRF_SECRET,
      process.env.JWT_SECRET,
      databaseUrl,
    ]),
    requirePrivilegedTwoFactor: envBool(process.env.AUTH_REQUIRE_PRIVILEGED_2FA, isProduction),
    stepUpMinutes: envInt(process.env.AUTH_STEP_UP_MINUTES, 10),
    passwordResetTtlMinutes: envInt(process.env.AUTH_RESET_TOKEN_TTL_MINUTES, 30),
    emailVerificationTtlMinutes: envInt(process.env.AUTH_VERIFY_TOKEN_TTL_MINUTES, 24 * 60),
    accountTokenMinIntervalSeconds: envInt(process.env.AUTH_TOKEN_MIN_INTERVAL_SECONDS, 60),
    globalRateLimit: {
      max: envInt(process.env.RATE_LIMIT_MAX, 300),
      anonymousMax: Math.max(1, envInt(process.env.RATE_LIMIT_ANON_MAX, 3000)),
      timeWindow: process.env.RATE_LIMIT_WINDOW ?? '1 minute',
    },
    oauth: {
      google: {
        clientId: process.env.GOOGLE_CLIENT_ID?.trim() ?? '',
        clientIds: [
          ...new Set([
            ...(process.env.GOOGLE_CLIENT_ID?.trim() ? [process.env.GOOGLE_CLIENT_ID.trim()] : []),
            ...envList(process.env.GOOGLE_CLIENT_IDS),
          ]),
        ],
      },
      apple: {
        clientId: process.env.APPLE_CLIENT_ID?.trim() ?? '',
        clientIds: [
          ...new Set([
            ...(process.env.APPLE_CLIENT_ID?.trim() ? [process.env.APPLE_CLIENT_ID.trim()] : []),
            ...envList(process.env.APPLE_CLIENT_IDS),
          ]),
        ],
        redirectUri: process.env.APPLE_REDIRECT_URI?.trim() || `${appOrigin}/login`,
      },
    },
  },

  rateLimits: {
    panelUpload: {
      max: envInt(process.env.UPLOAD_RATE_MAX, 30),
      timeWindow: process.env.UPLOAD_RATE_WINDOW ?? '10 minutes',
    },
    publicUpload: {
      max: envInt(process.env.UPLOAD_PUBLIC_RATE_MAX, 20),
      timeWindow: process.env.UPLOAD_PUBLIC_RATE_WINDOW ?? '10 minutes',
    },
    adRequestUpload: {
      max: envInt(process.env.UPLOAD_AD_REQUEST_RATE_MAX, 5),
      timeWindow: process.env.UPLOAD_AD_REQUEST_RATE_WINDOW ?? '15 minutes',
    },
    adReport: {
      max: envInt(process.env.AD_REPORT_RATE_MAX, 60),
      timeWindow: process.env.AD_REPORT_RATE_WINDOW ?? '1 minute',
    },
    adReportExport: {
      max: envInt(process.env.AD_REPORT_EXPORT_RATE_MAX, 30),
      timeWindow: process.env.AD_REPORT_EXPORT_RATE_WINDOW ?? '1 minute',
    },
  },

  rateLimitStore: {
    driver: parseRateLimitDriver(process.env.RATE_LIMIT_STORE),
    chunkSize: Math.max(1, envInt(process.env.RATE_LIMIT_CHUNK, 20)),
  },

  reports: {
    maxConcurrent: Math.max(1, envInt(process.env.REPORT_MAX_CONCURRENT, 2)),
    queueTimeoutMs: envInt(process.env.REPORT_QUEUE_TIMEOUT_MS, 2000),
    statementTimeoutMs: envInt(process.env.REPORT_STATEMENT_TIMEOUT_MS, 3000),
    cacheTtlMs: envInt(process.env.REPORT_CACHE_TTL_MS, 15000),
  },

  metrics: {
    token: process.env.METRICS_TOKEN?.trim() ?? '',
    windowMinutes: Math.max(1, envInt(process.env.METRICS_WINDOW_MINUTES, 5)),
    rateLimitAlertPerWindow: envInt(process.env.METRICS_RATE_LIMIT_ALERT_PER_WINDOW, 200),
    latencyAlertMs: envInt(process.env.METRICS_LATENCY_ALERT_MS, 1000),
    latencyAlertMinSamples: envInt(process.env.METRICS_LATENCY_ALERT_MIN_SAMPLES, 100),
    securityBurstPerIp: envInt(process.env.METRICS_SECURITY_BURST_PER_IP, 20),
  },

  notifications: {
    transport: ['log', 'noop', 'resend'].includes(process.env.OUTBOX_TRANSPORT ?? '')
      ? process.env.OUTBOX_TRANSPORT
      : 'log',
    resendApiKey: process.env.RESEND_API_KEY ?? '',
    mailFrom: process.env.MAIL_FROM ?? '',
    intervalMs: notificationsIntervalMs,
    batchSize: envInt(process.env.OUTBOX_BATCH_SIZE, 20),
    maxAttempts: envInt(process.env.OUTBOX_MAX_ATTEMPTS, 5),
    retryBaseMs: envInt(process.env.OUTBOX_RETRY_BASE_MS, 60_000),
  },

  savedAlerts: {
    intervalMs: envInt(process.env.SAVED_ALERTS_INTERVAL_MS, 10 * 60 * 1000),
    minNotifyMinutes: envInt(process.env.SAVED_ALERTS_MIN_MINUTES, 60),
    lookbackHours: envInt(process.env.SAVED_ALERTS_LOOKBACK_HOURS, 48),
    batchSize: envInt(process.env.SAVED_ALERTS_BATCH_SIZE, 50),
  },

  push: {
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY?.trim() ?? '',
    vapidPrivateKey: process.env.VAPID_PRIVATE_KEY?.trim() ?? '',
    vapidSubject: process.env.VAPID_SUBJECT?.trim() || 'mailto:noreply@hamvatan.se',
    firebaseServiceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() ?? '',
    intervalMs: Math.max(5000, envInt(process.env.PUSH_DISPATCH_INTERVAL_MS, 30_000)),
    batchSize: Math.min(500, Math.max(10, envInt(process.env.PUSH_BATCH_SIZE, 250))),
    receiptRetentionDays: Math.max(7, envInt(process.env.PUSH_RECEIPT_RETENTION_DAYS, 30)),
  },

  slo: {
    queueAgeSeconds: envInt(process.env.QUEUE_AGE_SLO_SECONDS, 24 * 60 * 60),
    outboxAgeSeconds: envInt(
      process.env.OUTBOX_AGE_SLO_SECONDS,
      Math.round((notificationsIntervalMs / 1000) * 2),
    ),
  },

  team: {
    assignmentCapacity: Math.max(1, envInt(process.env.TEAM_ASSIGNMENT_CAPACITY, 10)),
  },

  adRequests: {
    statusRateLimit: {
      max: envInt(process.env.STATUS_RATE_MAX, 30),
      timeWindow: process.env.STATUS_RATE_WINDOW ?? '1 minute',
    },
  },

  maintenance: {
    expiryIntervalMs: envInt(process.env.EXPIRY_SWEEP_INTERVAL_MS, 60 * 60 * 1000),
    auditRetentionDays: envInt(process.env.AUDIT_RETENTION_DAYS, 365),
    auditRetentionIntervalMs: envInt(process.env.AUDIT_RETENTION_INTERVAL_MS, 24 * 60 * 60 * 1000),
    schedulerTickMs: envInt(process.env.SCHEDULER_TICK_MS, 15_000),
    schedulerLeaseSeconds: envInt(process.env.SCHEDULER_LEASE_SECONDS, 300),
    adRollupIntervalMs: envInt(process.env.AD_ROLLUP_INTERVAL_MS, 24 * 60 * 60 * 1000),
    partitionIntervalMs: envInt(process.env.PARTITION_INTERVAL_MS, 24 * 60 * 60 * 1000),
    partitionMonthsAhead: envInt(process.env.AD_PARTITION_MONTHS_AHEAD, 3),
    adEventRetentionDays: envInt(process.env.AD_EVENT_RETENTION_DAYS, 180),
    searchStatsRetentionDays: envInt(process.env.SEARCH_STATS_RETENTION_DAYS, 90),
    searchStatsRetentionIntervalMs: envInt(
      process.env.SEARCH_STATS_RETENTION_INTERVAL_MS,
      24 * 60 * 60 * 1000,
    ),
  },
}

assertProductionSecrets({
  isProduction,
  databaseUrl,
  appOrigin,
  adminOrigin,
  cookieSecure: config.session.secureCookie,
})
