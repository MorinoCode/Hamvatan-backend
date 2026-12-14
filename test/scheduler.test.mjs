import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { closePool, query } from '../src/db/pool.js'
import { runDueJobs, syncSchedules } from '../src/lib/scheduler.js'

// زمان‌بندی پایدار روی دیتابیس واقعی: claim/lease، ثبت نتیجه، جبران و
// چرخه عمر پارتیشن‌ها. هیچ job واقعی با setInterval اینجا اجرا نمی‌شود.

const runId = randomUUID().slice(0, 8)
const okJob = `test_ok_${runId}`
const failJob = `test_fail_${runId}`
const leaseJob = `test_lease_${runId}`
const ownerJob = `test_owner_${runId}`
const releaseJob = `test_release_${runId}`
const testJobs = [okJob, failJob, leaseJob, ownerJob, releaseJob]
const worker = `test-worker-${runId}`
const statCreativeId = 9_000_000_000 + Number.parseInt(runId.slice(0, 6), 16)
const logger = { info() {}, warn() {} }

async function makeDue(name, intervalSeconds = 60) {
  await query(
    `INSERT INTO scheduled_jobs (name, interval_seconds, next_run_at)
     VALUES ($1, $2, now() - interval '1 second')
     ON CONFLICT (name) DO UPDATE
       SET interval_seconds = EXCLUDED.interval_seconds,
           next_run_at = now() - interval '1 second',
           locked_until = NULL, locked_by = NULL,
           last_status = NULL, last_error = NULL, last_duration_ms = NULL`,
    [name, intervalSeconds],
  )
}

async function jobRow(name) {
  const { rows } = await query(
    `SELECT last_status, last_error, last_duration_ms, locked_until, locked_by,
            next_run_at > now() AS scheduled_ahead
       FROM scheduled_jobs WHERE name = $1`,
    [name],
  )
  return rows[0]
}

test.after(async () => {
  await query('DELETE FROM scheduled_jobs WHERE name = ANY($1)', [testJobs])
  await query('DELETE FROM ad_stats_daily WHERE creative_id = $1', [statCreativeId])
  await query('DROP TABLE IF EXISTS ad_impressions_2020_01')
  await query('DROP TABLE IF EXISTS ad_clicks_2020_01')
  await closePool()
})

test('a due job runs once, records success and schedules the next run', async () => {
  await syncSchedules([{ name: okJob, intervalMs: 60_000 }])

  let calls = 0
  const jobs = [
    {
      name: okJob,
      intervalMs: 60_000,
      handler: async () => {
        calls += 1
        return { checked: true }
      },
    },
  ]

  const first = await runDueJobs({ jobs, workerId: worker, logger })
  assert.equal(calls, 1)
  assert.equal(first.length, 1)
  assert.equal(first[0].status, 'ok')

  const row = await jobRow(okJob)
  assert.equal(row.last_status, 'ok')
  assert.equal(row.last_error, null)
  assert.equal(row.locked_until, null)
  assert.equal(row.locked_by, null)
  assert.equal(row.scheduled_ahead, true, 'next_run_at باید به آینده منتقل شود')
  assert.ok(Number(row.last_duration_ms) >= 0)

  // بلافاصله بعد از اجرا سررسید نیست: کار تکراری در tick بعدی انجام نمی‌شود.
  const second = await runDueJobs({ jobs, workerId: worker, logger })
  assert.equal(second.length, 0)
  assert.equal(calls, 1)
})

test('two workers cannot claim the same due job (lease + SKIP LOCKED)', async () => {
  await makeDue(leaseJob)

  let calls = 0
  const jobs = [
    {
      name: leaseJob,
      intervalMs: 60_000,
      handler: async () => {
        calls += 1
        await new Promise((resolve) => setTimeout(resolve, 100))
      },
    },
  ]

  const [a, b] = await Promise.all([
    runDueJobs({ jobs, workerId: `${worker}-a`, logger }),
    runDueJobs({ jobs, workerId: `${worker}-b`, logger }),
  ])

  assert.equal(calls, 1, 'فقط یکی از دو نمونه باید job را اجرا کند')
  assert.equal(a.length + b.length, 1)
  assert.equal((await jobRow(leaseJob)).locked_until, null)
})

test('a failing job is recorded with its error and does not break the tick', async () => {
  await makeDue(failJob)

  const results = await runDueJobs({
    jobs: [
      { name: failJob, intervalMs: 60_000, handler: async () => Promise.reject(new Error('boom')) },
    ],
    workerId: worker,
    logger,
  })

  assert.equal(results.length, 1)
  assert.equal(results[0].status, 'failed')
  const row = await jobRow(failJob)
  assert.equal(row.last_status, 'failed')
  assert.match(row.last_error, /boom/)
  assert.equal(row.locked_until, null, 'lease بعد از خطا آزاد می‌شود')
  assert.equal(row.scheduled_ahead, true, 'job شکست‌خورده هم دوباره زمان‌بندی می‌شود')
})

test('a late finisher cannot clear a lease another worker now holds', async () => {
  await makeDue(ownerJob)
  await query(
    `UPDATE scheduled_jobs SET locked_by = $2, locked_until = now() + interval '1 minute' WHERE name = $1`,
    [ownerJob, `${worker}-new`],
  )

  const stale = await query('SELECT finish_scheduled_job($1, $2, $3, $4, $5) AS ok', [
    ownerJob, 'ok', 1, null, `${worker}-old`,
  ])
  assert.equal(stale.rows[0].ok, false)
  const held = await jobRow(ownerJob)
  assert.equal(held.locked_by, `${worker}-new`, 'lease اجرای تازه باید بماند')
  assert.equal(held.scheduled_ahead, false)

  const owner = await query('SELECT finish_scheduled_job($1, $2, $3, $4, $5) AS ok', [
    ownerJob, 'ok', 1, null, `${worker}-new`,
  ])
  assert.equal(owner.rows[0].ok, true)
  assert.equal((await jobRow(ownerJob)).locked_until, null)
})

test('stopping releases claimed jobs that have not started yet', async () => {
  await makeDue(releaseJob)
  let calls = 0
  const results = await runDueJobs({
    jobs: [{ name: releaseJob, intervalMs: 60_000, handler: async () => { calls += 1 } }],
    workerId: worker,
    logger,
    shouldStop: () => true,
  })

  assert.equal(calls, 0)
  assert.deepEqual(results, [{ name: releaseJob, status: 'released' }])
  const row = await jobRow(releaseJob)
  assert.equal(row.locked_until, null)
  assert.equal(row.scheduled_ahead, false, 'job آزادشده همچنان سررسیده می‌ماند')
})

test('ensure_ad_event_partitions creates current and future months idempotently', async () => {
  const first = await query('SELECT ensure_ad_event_partitions($1) AS created', [3])
  assert.ok(Number(first.rows[0].created) >= 0)

  const second = await query('SELECT ensure_ad_event_partitions($1) AS created', [3])
  assert.equal(Number(second.rows[0].created), 0, 'اجرای دوباره پارتیشن تکراری نمی‌سازد')

  const { rows: expected } = await query(
    `SELECT to_char(date_trunc('month', now()) + make_interval(months => g), 'YYYY_MM') AS month
       FROM generate_series(0, 3) g`,
  )
  const { rows: actual } = await query('SELECT month FROM ad_event_partition_status()')
  const months = new Set(actual.map((row) => row.month))
  for (const row of expected) {
    assert.ok(months.has(row.month), `پارتیشن ماه ${row.month} باید وجود داشته باشد`)
  }
})

test('old partitions with unrolled events are kept, then dropped after rollup', async () => {
  // پارتیشن قدیمی و خارج از بازه نگهداشت، با یک رویداد واقعی.
  await query(
    `CREATE TABLE IF NOT EXISTS ad_impressions_2020_01 PARTITION OF ad_impressions
       FOR VALUES FROM ('2020-01-01') TO ('2020-02-01')`,
  )
  await query(
    `CREATE TABLE IF NOT EXISTS ad_clicks_2020_01 PARTITION OF ad_clicks
       FOR VALUES FROM ('2020-01-01') TO ('2020-02-01')`,
  )
  await query(
    `INSERT INTO ad_impressions (occurred_at, creative_id, campaign_id, placement_id)
     VALUES ('2020-01-15', $1, 1, 1)`,
    [statCreativeId],
  )

  const guarded = await query('SELECT * FROM drop_old_ad_event_partitions($1, $2)', [
    180,
    ['2020_01'],
  ])
  assert.deepEqual(guarded.rows[0].skipped_unrolled, ['2020_01'])
  assert.deepEqual(guarded.rows[0].dropped, [])
  assert.ok(await query("SELECT to_regclass('ad_impressions_2020_01') AS t").then((r) => r.rows[0].t))

  // بعد از rollup همان ماه، حذف امن است.
  await query(
    `INSERT INTO ad_stats_daily (day, creative_id, campaign_id, placement_id, impressions, clicks)
     VALUES ('2020-01-15', $1, 1, 1, 1, 0)`,
    [statCreativeId],
  )

  const dropped = await query('SELECT * FROM drop_old_ad_event_partitions($1, $2)', [
    180,
    ['2020_01'],
  ])
  assert.deepEqual(dropped.rows[0].skipped_unrolled, [])
  assert.deepEqual(dropped.rows[0].dropped.sort(), [
    'ad_clicks_2020_01',
    'ad_impressions_2020_01',
  ])
  const gone = await query(
    "SELECT to_regclass('ad_impressions_2020_01') AS a, to_regclass('ad_clicks_2020_01') AS b",
  )
  assert.equal(gone.rows[0].a, null)
  assert.equal(gone.rows[0].b, null)
})

test('partition retention refuses a window shorter than 30 days', async () => {
  await assert.rejects(() => query('SELECT drop_old_ad_event_partitions($1)', [7]))
})
