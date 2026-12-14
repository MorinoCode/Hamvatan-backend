import { config } from '../config.js'
import { query as dbQuery } from '../db/pool.js'
import { evaluateRuntimeAlerts } from './metrics.js'
import { collectDiskUsage } from './uploads.js'
import { APP_VERSION } from './version.js'

// سلامت سرویس دو سطح دارد:
// - liveness: فقط «پروسه زنده است»؛ به دیتابیس دست نمی‌زند تا در قطعی DB هم ۲۰۰ بدهد.
// - readiness: اتصال و تأخیر دیتابیس + عمق صف بازبینی + بک‌لاگ صف اعلان‌ها + SLO سن صف.
//
// SLO به‌معنای «آماده بودن» نیست: صف می‌تواند عمیق/قدیمی باشد ولی سرویس هنوز آماده
// باشد. برای همین شکست SLO وضعیت readiness را خراب نمی‌کند و هشدار جداگانه دارد
// (`GET /api/health/slo`) تا probeهای استقرار باعث ری‌استارت نشوند.

const READINESS_SQL = `
  SELECT
    (SELECT count(*)::int FROM ad_requests WHERE status = 'pending') AS pending_requests,
    (SELECT count(*)::int FROM ad_requests WHERE status = 'needs_info') AS needs_info_requests,
    (SELECT floor(extract(epoch FROM now() - min(created_at)))::int
       FROM ad_requests WHERE status IN ('pending', 'needs_info')) AS oldest_open_age_seconds,
    (SELECT floor(extract(epoch FROM now() - min(created_at)))::int
       FROM ad_requests WHERE status = 'pending') AS pending_request_oldest_age_seconds,
    (SELECT GREATEST(
       (SELECT floor(extract(epoch FROM now() - min(created_at)))::int
          FROM classified_ads WHERE status = 'pending_review'),
       (SELECT floor(extract(epoch FROM now() - min(created_at)))::int
          FROM job_ads WHERE status = 'pending_review')
     )) AS listings_oldest_age_seconds,
    (SELECT count(*)::int FROM notification_outbox WHERE status = 'queued') AS outbox_queued,
    (SELECT floor(extract(epoch FROM now() - min(created_at)))::int
       FROM notification_outbox WHERE status = 'queued') AS outbox_oldest_lag_seconds,
    (SELECT count(*)::int FROM notification_outbox WHERE status = 'failed') AS outbox_failed
`

// هر صف یک target و یک کد هشدار ثابت دارد؛ مصرف‌کننده (مانیتور/cron) فقط کد را
// می‌بیند و به ساختار داخلی وابسته نمی‌شود. needs_info منتظر پاسخ کاربر است، نه
// اقدام تیم؛ بنابراین در SLO صف بازبینی شمرده نمی‌شود.
const SLO_QUEUES = [
  {
    queue: 'adRequests',
    code: 'ad_request_queue_age_slo',
    label: 'درخواست‌های تبلیغ',
    severity: 'warning',
  },
  {
    queue: 'listings',
    code: 'listing_queue_age_slo',
    label: 'آگهی‌های در انتظار بازبینی',
    severity: 'warning',
  },
  {
    queue: 'outbox',
    code: 'outbox_queue_age_slo',
    label: 'اعلان‌های صف خروجی',
    severity: 'critical',
  },
]

function nullableInt(value) {
  return value === null || value === undefined ? null : Number(value)
}

/**
 * ارزیابی خالص SLO بدون دیتابیس؛ تست‌ها و مصرف‌کننده‌های دیگر می‌توانند مستقیم
 * از آن استفاده کنند. `null` یعنی صف خالی است و هرگز هشدار نمی‌دهد.
 */
export function evaluateQueueSlo({
  queueAgeSeconds = config.slo.queueAgeSeconds,
  outboxAgeSeconds = config.slo.outboxAgeSeconds,
  ages = {},
  checkedAt = new Date(),
} = {}) {
  const targets = {
    adRequests: queueAgeSeconds,
    listings: queueAgeSeconds,
    outbox: outboxAgeSeconds,
  }

  const queues = {}
  const alerts = []

  for (const definition of SLO_QUEUES) {
    const oldestAgeSeconds = nullableInt(ages[definition.queue])
    const targetSeconds = targets[definition.queue]
    const breached = oldestAgeSeconds !== null && oldestAgeSeconds >= targetSeconds

    queues[definition.queue] = {
      oldestAgeSeconds,
      targetSeconds,
      status: breached ? 'breached' : 'ok',
    }

    if (breached) {
      alerts.push({
        code: definition.code,
        queue: definition.queue,
        severity: definition.severity,
        oldestAgeSeconds,
        targetSeconds,
        message: `سن صف ${definition.label} از SLO عبور کرده است (${oldestAgeSeconds}s ≥ ${targetSeconds}s).`,
      })
    }
  }

  return {
    status: alerts.length > 0 ? 'breached' : 'ok',
    checkedAt: checkedAt.toISOString(),
    queues,
    alerts,
  }
}

/**
 * گزارش سبک برای مانیتور هشدار: ۲۰۰ = هیچ هشدار فعالی نیست، ۵۰۳ = حداقل یک
 * صف از SLO عبور کرده یا اندازه‌گیری ممکن نیست. این مسیر probe آمادگی نیست.
 */
export function sloAlertReport(readiness) {
  const checkedAt = readiness?.checkedAt ?? new Date().toISOString()

  if (readiness?.status !== 'ok' || !readiness.slo) {
    return {
      status: 'unknown',
      checkedAt,
      queues: null,
      alerts: [
        {
          code: 'slo_unavailable',
          queue: null,
          severity: 'critical',
          oldestAgeSeconds: null,
          targetSeconds: null,
          message: 'وضعیت SLO قابل اندازه‌گیری نیست؛ دیتابیس در دسترس نیست.',
        },
      ],
    }
  }

  const alerts = [...readiness.slo.alerts]

  // پر شدن دیسک، برخلاف صف، سرویس را واقعاً می‌خواباند؛ پس همان‌جا هشدار می‌دهد.
  if (readiness.disk?.status === 'low') {
    alerts.push({
      code: 'disk_space_low',
      queue: null,
      severity: 'critical',
      oldestAgeSeconds: null,
      targetSeconds: null,
      usedPercent: readiness.disk.usedPercent,
      message: `فضای دیسک آپلود به ${readiness.disk.usedPercent}% رسیده است (آستانه ${readiness.disk.alertPercent}%).`,
    })
  }

  // هشدارهای زمان اجرا (موج ۴۲۹ و p95) کنار هشدار صف و دیسک می‌آیند.
  alerts.push(...evaluateRuntimeAlerts())

  return {
    status: alerts.length > 0 ? 'alert' : 'ok',
    checkedAt,
    queues: readiness.slo.queues,
    alerts,
  }
}

export function livenessPayload({ uptimeSeconds = process.uptime(), now = new Date() } = {}) {
  return {
    status: 'ok',
    version: APP_VERSION,
    uptimeSeconds: Math.round(Number(uptimeSeconds)),
    checkedAt: now.toISOString(),
  }
}

/**
 * @param {{ runQuery?: Function, now?: Date }} options
 * runQuery قابل تعویض است تا مسیر «دیتابیس در دسترس نیست» بدون خرابی واقعی آزموده شود.
 */
export async function collectReadiness({ runQuery = dbQuery, now = new Date(), diskUsage = collectDiskUsage } = {}) {
  const startedAt = performance.now()

  try {
    const { rows } = await runQuery(READINESS_SQL)
    const latencyMs = Math.round((performance.now() - startedAt) * 10) / 10
    const row = rows[0] ?? {}
    // دیسک مستقل از دیتابیس اندازه‌گیری می‌شود؛ خطایش readiness را خراب نمی‌کند.
    const disk = await diskUsage().catch(() => ({ status: 'unknown', usedPercent: null, freeBytes: null }))

    return {
      status: 'ok',
      version: APP_VERSION,
      checkedAt: now.toISOString(),
      db: { status: 'up', latencyMs },
      queue: {
        pending: Number(row.pending_requests ?? 0),
        needsInfo: Number(row.needs_info_requests ?? 0),
        oldestOpenAgeSeconds: nullableInt(row.oldest_open_age_seconds),
      },
      outbox: {
        queued: Number(row.outbox_queued ?? 0),
        oldestQueuedLagSeconds: nullableInt(row.outbox_oldest_lag_seconds),
        failed: Number(row.outbox_failed ?? 0),
      },
      disk,
      slo: evaluateQueueSlo({
        ages: {
          adRequests: row.pending_request_oldest_age_seconds,
          listings: row.listings_oldest_age_seconds,
          outbox: row.outbox_oldest_lag_seconds,
        },
        checkedAt: now,
      }),
    }
  } catch {
    // بدون پیام خطا/stack: readiness فقط می‌گوید وابستگی در دسترس نیست.
    return {
      status: 'degraded',
      version: APP_VERSION,
      checkedAt: now.toISOString(),
      db: { status: 'down', latencyMs: null, code: 'db_unreachable' },
      queue: null,
      outbox: null,
      slo: null,
    }
  }
}
