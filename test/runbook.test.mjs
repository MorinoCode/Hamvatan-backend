import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { config } from '../src/config.js'

// آستانه‌های RUNBOOK.md باید دقیقاً از config واقعی بیایند؛ اگر کد یا سند عوض شود
// و هم‌خوان نمانند، این تست fail می‌شود (جلوگیری از drift بی‌صدا).

async function readThresholds() {
  const runbook = await readFile(new URL('../RUNBOOK.md', import.meta.url), 'utf8')
  const block = runbook.split('<!-- thresholds:start -->')[1]?.split('<!-- thresholds:end -->')[0]

  assert.ok(block, 'بلوک ماشین‌خوان آستانه‌ها در RUNBOOK.md هست')

  const parsed = {}
  for (const line of block.split('\n')) {
    const match = line.match(/^([A-Z_]+)=(.*)$/)
    if (match) parsed[match[1]] = match[2].trim()
  }
  return { runbook, parsed }
}

function expectedThresholds() {
  // آستانه‌های مشتق‌شده به‌صورت ضریبی از config ساخته می‌شوند، نه عدد ثابت.
  const lagAlertSeconds = Math.round((config.notifications.intervalMs / 1000) * 2)
  const expiryStaleSeconds = Math.round((config.maintenance.expiryIntervalMs / 1000) * 2)

  return {
    OUTBOX_INTERVAL_MS: String(config.notifications.intervalMs),
    OUTBOX_BATCH_SIZE: String(config.notifications.batchSize),
    OUTBOX_MAX_ATTEMPTS: String(config.notifications.maxAttempts),
    OUTBOX_RETRY_BASE_MS: String(config.notifications.retryBaseMs),
    OUTBOX_LAG_ALERT_SECONDS: String(lagAlertSeconds),
    OUTBOX_QUEUED_ALERT_COUNT: String(config.notifications.batchSize),
    QUEUE_AGE_SLO_SECONDS: String(config.slo.queueAgeSeconds),
    OUTBOX_AGE_SLO_SECONDS: String(config.slo.outboxAgeSeconds),
    EXPIRY_SWEEP_INTERVAL_MS: String(config.maintenance.expiryIntervalMs),
    EXPIRY_STALE_ALERT_SECONDS: String(expiryStaleSeconds),
    AUDIT_RETENTION_DAYS: String(config.maintenance.auditRetentionDays),
    AUDIT_RETENTION_INTERVAL_MS: String(config.maintenance.auditRetentionIntervalMs),
    SCHEDULER_TICK_MS: String(config.maintenance.schedulerTickMs),
    SCHEDULER_LEASE_SECONDS: String(config.maintenance.schedulerLeaseSeconds),
    AD_ROLLUP_INTERVAL_MS: String(config.maintenance.adRollupIntervalMs),
    PARTITION_INTERVAL_MS: String(config.maintenance.partitionIntervalMs),
    AD_PARTITION_MONTHS_AHEAD: String(config.maintenance.partitionMonthsAhead),
    AD_EVENT_RETENTION_DAYS: String(config.maintenance.adEventRetentionDays),
    STATUS_RATE_MAX: String(config.adRequests.statusRateLimit.max),
    STATUS_RATE_WINDOW: String(config.adRequests.statusRateLimit.timeWindow),
    GLOBAL_RATE_MAX: String(config.auth.globalRateLimit.max),
    UPLOAD_RATE_MAX: String(config.rateLimits.panelUpload.max),
    UPLOAD_PUBLIC_RATE_MAX: String(config.rateLimits.publicUpload.max),
    AD_REPORT_RATE_MAX: String(config.rateLimits.adReport.max),
    AD_REPORT_EXPORT_RATE_MAX: String(config.rateLimits.adReportExport.max),
    AUTH_FORGOT_RATE_MAX: String(config.auth.forgotPasswordRateLimit.max),
    AUTH_RESET_RATE_MAX: String(config.auth.resetPasswordRateLimit.max),
    AUTH_VERIFY_RATE_MAX: String(config.auth.verifyEmailRateLimit.max),
    REPORT_MAX_CONCURRENT: String(config.reports.maxConcurrent),
    REPORT_QUEUE_TIMEOUT_MS: String(config.reports.queueTimeoutMs),
    REPORT_STATEMENT_TIMEOUT_MS: String(config.reports.statementTimeoutMs),
    REPORT_CACHE_TTL_MS: String(config.reports.cacheTtlMs),
    AUTH_STEP_UP_MINUTES: String(config.auth.stepUpMinutes),
    AUTH_MAX_LOCK_MINUTES: String(config.auth.maxLockMinutes),
    AUTH_PROGRESSIVE_DELAY_MS: String(config.auth.progressiveDelayMs),
    AUTH_MAX_PROGRESSIVE_DELAY_MS: String(config.auth.maxProgressiveDelayMs),
    METRICS_SECURITY_BURST_PER_IP: String(config.metrics.securityBurstPerIp),
    AD_EVENT_DEDUP_WINDOW_MINUTES: String(config.ads.eventDedupWindowMinutes),
    AD_EVENT_DAILY_CAP_PER_CAMPAIGN: String(config.ads.eventDailyCapPerCampaign),
    METRICS_WINDOW_MINUTES: String(config.metrics.windowMinutes),
    METRICS_RATE_LIMIT_ALERT_PER_WINDOW: String(config.metrics.rateLimitAlertPerWindow),
    METRICS_LATENCY_ALERT_MS: String(config.metrics.latencyAlertMs),
    METRICS_LATENCY_ALERT_MIN_SAMPLES: String(config.metrics.latencyAlertMinSamples),
  }
}

test('RUNBOOK thresholds match the real config values exactly', async () => {
  const { parsed } = await readThresholds()
  assert.deepEqual(parsed, expectedThresholds())
})

test('RUNBOOK names the env var behind every threshold', async () => {
  const { runbook } = await readThresholds()
  for (const name of Object.keys(expectedThresholds())) {
    assert.ok(runbook.includes(name), `RUNBOOK باید ${name} را نام ببرد`)
  }
})

test('RUNBOOK covers every operational signal with an action', async () => {
  const { runbook } = await readThresholds()
  for (const signal of [
    '/api/health/live',
    '/api/health/ready',
    '/api/health/slo',
    'outbox.oldestQueuedLagSeconds',
    'expire_stale_listings',
    'runAuditRetention',
    'scheduled_jobs',
    'ad_event_partitions',
    'STATUS_RATE_MAX',
  ]) {
    assert.ok(runbook.includes(signal), `RUNBOOK سیگنال ${signal} را پوشش می‌دهد`)
  }
  assert.match(runbook, /اقدام/)
})
