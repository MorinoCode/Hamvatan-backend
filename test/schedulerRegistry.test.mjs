import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { closePool, query } from '../src/db/pool.js'
import { createJobRegistry, startScheduler, syncSchedules } from '../src/lib/scheduler.js'
import { createNoopTransport } from '../src/lib/outbox.js'

// رجیستری زمان‌بند: هر handler باید با دیتابیس واقعی اجرا شود و خروجی/نتیجه
// قابل مشاهده بدهد. این تست خودِ مسیر jobها را می‌سنجد، نه mock.

after(async () => {
  await query("DELETE FROM scheduled_jobs WHERE name LIKE 'test_sync_%'")
  await closePool()
})

test('every registered job handler runs against the real database', async () => {
  const jobs = createJobRegistry({ logger: { info() {}, warn() {}, error() {} }, transport: createNoopTransport() })
  assert.equal(jobs.length, 19)
  assert.equal(new Set(jobs.map((job) => job.name)).size, jobs.length)
  for (const job of jobs) {
    assert.ok(job.intervalMs > 0, job.name)
  }

  const byName = new Map(jobs.map((job) => [job.name, job]))
  for (const name of [
    'session_purge',
    'upload_gc',
    'account_token_purge',
    'rate_limit_purge',
    'ad_event_dedupe_purge',
    'login_throttle_purge',
    'outbox_dispatch',
    'push_dispatch',
    'push_receipt_purge',
    'saved_search_alerts',
    'listing_expiry_reminders',
    'expiry_sweep',
    'audit_retention',
    'search_stats_purge',
    'audit_chain_check',
    'ad_waitlist_promote',
    'ad_request_reminders',
    'ad_rollup',
    'ad_partitions',
  ]) {
    const outcome = await byName.get(name).handler()
    assert.notEqual(outcome, undefined, name)
  }

  const broken = await byName.get('audit_chain_check').handler()
  assert.equal(typeof broken, 'number')
})

test('a failing scheduler tick is caught, logged and leaves the loop healthy', async () => {
  const warnings = []
  const brokenJobs = new Proxy([], {
    get(target, property) {
      if (property === Symbol.iterator) throw new Error('registry broken')
      return target[property]
    },
  })
  const scheduler = startScheduler({
    jobs: brokenJobs,
    tickMs: 5,
    logger: { warn: (...args) => warnings.push(args), info() {}, error() {} },
  })
  await scheduler.tick()
  await new Promise((resolve) => setTimeout(resolve, 30))
  await scheduler.stop()
  assert.ok(warnings.length >= 1)
  assert.match(String(warnings[0][1]), /scheduler tick failed/)
})

test('syncSchedules writes the registry intervals and clamps tiny ones', async () => {
  await syncSchedules([
    { name: 'test_sync_small', intervalMs: 1 },
    { name: 'test_sync_large', intervalMs: 120_000 },
  ])
  await syncSchedules([{ name: 'test_sync_small', intervalMs: 2 }])
  const { rows } = await query(
    "SELECT name, interval_seconds FROM scheduled_jobs WHERE name LIKE 'test_sync_%' ORDER BY name",
  )
  assert.deepEqual(rows, [
    { name: 'test_sync_large', interval_seconds: 120 },
    { name: 'test_sync_small', interval_seconds: 5 },
  ])
})
