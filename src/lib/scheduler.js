import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { config } from '../config.js'
import { query, withTransaction } from '../db/pool.js'
import { verifyAuditChain } from './audit.js'
import { runAuditRetention, runExpirySweep } from './maintenance.js'
import { recordAuditChainCheck } from './metrics.js'
import { dispatchOutboxBatch } from './outbox.js'
import { dispatchPushEventsBatch, purgePushDeliveryReceipts } from './pushEvents.js'
import { runSavedSearchAlerts } from './savedAlerts.js'
import { purgeSearchStats } from './searchStats.js'
import { runUploadGc } from './uploads.js'
import { promoteAdWaitlist } from './adWaitlist.js'
import { remindStaleAdRequests } from './adReminders.js'
import { remindExpiringListings } from './listingReminders.js'

// زمان‌بندی پایدار: وضعیت jobها در جدول `scheduled_jobs` است، نه در حافظه.
// هر tick فقط jobهای سررسیده را با lease می‌گیرد؛ بنابراین ری‌استارت، اجرای
// نیمه‌کاره و چند نمونه API با هم کار درست می‌دهند.

const SESSION_PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000
const RATE_LIMIT_PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000
const ROLLUP_MAX_CATCHUP_DAYS = 31
const AUDIT_CHAIN_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
// جاب‌های سنگین شبانه سقف اجرای بالاتری دارند تا با رشد جدول‌ها به سقف ۱۰ثانیه‌ای
// درخواست‌های وب نخورند؛ `SET LOCAL` فقط روی همان تراکنش اثر می‌گذارد.
const HEAVY_JOB_STATEMENT_TIMEOUT_SQL = "SET LOCAL statement_timeout = '60s'"

/**
 * جمع‌زدن آمار روزانه با جبران روزهای ازدست‌رفته: از روز بعد از آخرین rollup
 * تا دیروز (حداکثر ۳۱ روز) اجرا می‌شود. rollup_ad_stats upsert است.
 */
export async function runDailyRollup({ logger = console } = {}) {
  const { rows } = await query(
    `WITH bounds AS (
       SELECT coalesce((SELECT max(day) + 1 FROM ad_stats_daily), current_date - 1) AS start_day,
              current_date - 1 AS end_day
     )
     SELECT d::date::text AS day
       FROM bounds, generate_series(bounds.start_day, bounds.end_day, interval '1 day') d
      WHERE d::date >= current_date - $1::int
      ORDER BY d`,
    [ROLLUP_MAX_CATCHUP_DAYS],
  )

  for (const row of rows) {
    await withTransaction(async (client) => {
      await client.query(HEAVY_JOB_STATEMENT_TIMEOUT_SQL)
      await client.query('SELECT rollup_ad_stats($1::date)', [row.day])
    })
  }

  const result = {
    days: rows.length,
    from: rows[0]?.day ?? null,
    to: rows.at(-1)?.day ?? null,
  }
  logger.info?.(result, 'ad rollup finished')
  return result
}

/**
 * پارتیشن ماه‌های آینده را از قبل می‌سازد و ماه‌های قدیمی‌تر از بازه نگهداشت
 * را حذف می‌کند. ماه بدون rollup حذف نمی‌شود (تابع SQL توضیح داده است).
 */
export async function runPartitionMaintenance({ logger = console } = {}) {
  const { rows: ensured } = await query('SELECT ensure_ad_event_partitions($1) AS created', [
    config.maintenance.partitionMonthsAhead,
  ])
  const { rows: dropped } = await query('SELECT * FROM drop_old_ad_event_partitions($1)', [
    config.maintenance.adEventRetentionDays,
  ])

  const result = {
    created: Number(ensured[0].created),
    // تابع SQL همیشه دقیقاً یک ردیف (دو آرایه، احتمالاً خالی) برمی‌گرداند.
    dropped: dropped[0].dropped,
    skippedUnrolled: dropped[0].skipped_unrolled,
  }
  logger.info?.(result, 'ad partition maintenance finished')
  return result
}

/** رجیستری jobها: هر job یک handler دارد که نتیجه‌اش در لاگ و DB ثبت می‌شود. */
export function createJobRegistry({ logger = console, transport }) {
  return [
    {
      name: 'session_purge',
      intervalMs: SESSION_PURGE_INTERVAL_MS,
      handler: () => query('SELECT purge_expired_sessions()'),
    },
    {
      name: 'upload_gc',
      intervalMs: config.uploads.gcIntervalMs,
      handler: () => runUploadGc({ logger }),
    },
    {
      name: 'account_token_purge',
      intervalMs: RATE_LIMIT_PURGE_INTERVAL_MS,
      handler: () => query('SELECT purge_account_tokens()'),
    },
    {
      name: 'rate_limit_purge',
      intervalMs: RATE_LIMIT_PURGE_INTERVAL_MS,
      handler: () => query('SELECT purge_rate_limit_counters()'),
    },
    {
      name: 'ad_event_dedupe_purge',
      intervalMs: RATE_LIMIT_PURGE_INTERVAL_MS,
      handler: () => query('SELECT purge_ad_event_dedupe()'),
    },
    {
      name: 'login_throttle_purge',
      intervalMs: RATE_LIMIT_PURGE_INTERVAL_MS,
      handler: () => query('SELECT purge_login_throttles()'),
    },
    {
      name: 'outbox_dispatch',
      intervalMs: config.notifications.intervalMs,
      handler: () => dispatchOutboxBatch({ transport, logger }),
    },
    {
      name: 'push_dispatch',
      intervalMs: config.push.intervalMs,
      handler: () => dispatchPushEventsBatch({ logger }),
    },
    {
      name: 'push_receipt_purge',
      intervalMs: config.maintenance.auditRetentionIntervalMs,
      handler: () => purgePushDeliveryReceipts({ logger }),
    },
    {
      // ایمیل دوره‌ای هشدار جست‌وجو؛ throttle داخل خود dispatcher است.
      name: 'saved_search_alerts',
      intervalMs: config.savedAlerts.intervalMs,
      handler: () => runSavedSearchAlerts({ logger }),
    },
    {
      name: 'expiry_sweep',
      intervalMs: config.maintenance.expiryIntervalMs,
      handler: () => runExpirySweep({ logger }),
    },
    {
      name: 'audit_retention',
      intervalMs: config.maintenance.auditRetentionIntervalMs,
      handler: () => runAuditRetention({ logger }),
    },
    {
      // آمار جست‌وجو تجمیع روزانه است؛ نگه‌داشت هم روزانه و ارزان است.
      name: 'search_stats_purge',
      intervalMs: config.maintenance.searchStatsRetentionIntervalMs,
      handler: () =>
        purgeSearchStats({ days: config.maintenance.searchStatsRetentionDays, logger }),
    },
    {
      name: 'audit_chain_check',
      intervalMs: AUDIT_CHAIN_CHECK_INTERVAL_MS,
      handler: async () => {
        const { broken, totalRows } = await withTransaction(async (client) => {
          await client.query(HEAVY_JOB_STATEMENT_TIMEOUT_SQL)
          const runQuery = (text, params) => client.query(text, params)
          const check = await verifyAuditChain({ runQuery })
          const { rows } = await runQuery('SELECT count(*)::int AS rows FROM admin_audit_log')
          return { broken: check.broken, totalRows: Number(rows[0].rows) }
        })
        recordAuditChainCheck({ broken, rows: totalRows })
        if (broken > 0) {
          logger.error({ broken }, 'زنجیره‌ی hash audit نمی‌خواند؛ احتمال دستکاری تاریخچه')
        }
        return broken
      },
    },
    {
      // هر ۲ دقیقه: آزاد شدن ظرفیت جایگاه، اولین آگهی صف را فعال می‌کند.
      name: 'ad_waitlist_promote',
      intervalMs: 2 * 60 * 1000,
      handler: () => promoteAdWaitlist({ logger }),
    },
    {
      // یادآوری روزانه درخواست‌های باز بیش از ۴۸ ساعت (ایمیل تیم).
      name: 'ad_request_reminders',
      intervalMs: 60 * 60 * 1000,
      handler: () => remindStaleAdRequests({ logger }),
    },
    {
      // یادآوری ۳ روز پیش از انقضای آگهی‌های فعال کاربران برای تمدید یک‌کلیکی.
      name: 'listing_expiry_reminders',
      intervalMs: 6 * 60 * 60 * 1000,
      handler: () => remindExpiringListings({ logger }),
    },
    {
      name: 'ad_rollup',
      intervalMs: config.maintenance.adRollupIntervalMs,
      handler: () => runDailyRollup({ logger }),
    },
    {
      name: 'ad_partitions',
      intervalMs: config.maintenance.partitionIntervalMs,
      handler: () => runPartitionMaintenance({ logger }),
    },
  ]
}

/** intervalهای رجیستری را با DB هم‌خوان می‌کند؛ next_run_at و وضعیت دست نمی‌خورد. */
export async function syncSchedules(jobs) {
  for (const job of jobs) {
    const seconds = Math.max(5, Math.round(job.intervalMs / 1000))
    await query(
      `INSERT INTO scheduled_jobs (name, interval_seconds)
       VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET interval_seconds = EXCLUDED.interval_seconds`,
      [job.name, seconds],
    )
  }
}

export function defaultWorkerId() {
  return `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`
}

/**
 * یک tick: jobهای سررسیده از رجیستری را اجرا می‌کند. خطای یک job بقیه را
 * متوقف نمی‌کند و در DB با آخرین خطا ثبت می‌شود.
 */
export async function runDueJobs({
  jobs,
  workerId,
  logger = console,
  limit = 10,
  shouldStop = () => false,
} = {}) {
  if (!Array.isArray(jobs) || jobs.length === 0) return []

  const byName = new Map(jobs.map((job) => [job.name, job]))
  const { rows: claimed } = await query(
    'SELECT job_name FROM claim_due_scheduled_jobs($1, $2, $3, $4)',
    [workerId, limit, config.maintenance.schedulerLeaseSeconds, [...byName.keys()]],
  )

  const results = []
  for (const { job_name: name } of claimed) {
    if (shouldStop()) {
      // خاموشی: job شروع‌نشده را نگه نمی‌داریم؛ lease آزاد می‌شود تا نمونهٔ دیگر
      // بدون ۵ دقیقه انتظار آن را بگیرد و SIGTERM پشت jobهای طولانی گیر نکند.
      await query(
        'UPDATE scheduled_jobs SET locked_until = NULL, locked_by = NULL WHERE name = $1 AND locked_by = $2',
        [name, workerId],
      ).catch((releaseError) => logger.warn?.({ err: releaseError }, 'scheduled job release failed'))
      results.push({ name, status: 'released' })
      continue
    }
    const job = byName.get(name)
    const startedAt = Date.now()
    try {
      const outcome = await job.handler()
      const durationMs = Date.now() - startedAt
      await query('SELECT finish_scheduled_job($1, $2, $3, $4, $5)', [
        name,
        'ok',
        durationMs,
        null,
        workerId,
      ])
      results.push({ name, status: 'ok', durationMs, outcome: outcome ?? null })
    } catch (error) {
      const durationMs = Date.now() - startedAt
      await query('SELECT finish_scheduled_job($1, $2, $3, $4, $5)', [
        name,
        'failed',
        durationMs,
        error?.message ?? String(error),
        workerId,
      ]).catch((finishError) => logger.warn?.({ err: finishError }, 'scheduled job finish failed'))
      logger.warn?.({ err: error, job: name, durationMs }, 'scheduled job failed')
      results.push({ name, status: 'failed', durationMs, error: error?.message ?? String(error) })
    }
  }
  return results
}

/**
 * اجرای دوره‌ای scheduler. tickهای هم‌زمان در یک پروسه سریال می‌شوند؛ بین
 * پروسه‌ها lease دیتابیس نقش قفل را دارد.
 */
export function startScheduler({
  jobs,
  logger = console,
  transport,
  tickMs = config.maintenance.schedulerTickMs,
  workerId = defaultWorkerId(),
} = {}) {
  const registry = jobs ?? createJobRegistry({ logger, transport })
  let timer = null
  let stopped = false
  let running = null
  let synced = false

  async function tick() {
    if (stopped) return []
    if (running) return running
    // بدون finally: قفل در هر دو مسیر موفق/خطا داخل خودِ اجرا آزاد می‌شود،
    // وگرنه unwind ناشی از throw هیچ‌گاه اتفاق نمی‌افتد و شاخه مرده می‌ماند.
    running = (async () => {
      let results
      try {
        if (!synced) {
          await syncSchedules(registry)
          synced = true
        }
        results = await runDueJobs({
          jobs: registry,
          workerId,
          logger,
          shouldStop: () => stopped,
        })
      } catch (error) {
        logger.warn?.({ err: error }, 'scheduler tick failed')
        results = []
      }
      running = null
      return results
    })()
    return running
  }

  timer = setInterval(() => {
    void tick()
  }, tickMs)
  timer.unref?.()
  void tick()

  return {
    workerId,
    tick,
    async stop() {
      stopped = true
      if (timer) clearInterval(timer)
      if (running) await running.catch(() => {})
    },
  }
}
