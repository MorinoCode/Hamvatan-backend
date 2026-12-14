import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { closePool, query } from '../src/db/pool.js'
import { promoteAdWaitlist } from '../src/lib/adWaitlist.js'
import { remindStaleAdRequests } from '../src/lib/adReminders.js'
import {
  createJobRegistry,
  defaultWorkerId,
  runDailyRollup,
  runDueJobs,
  runPartitionMaintenance,
  startScheduler,
  syncSchedules,
} from '../src/lib/scheduler.js'

// کارهای پس‌زمینه روی دیتابیس واقعی: رجیستری، tick، صف انتظار جایگاه و
// یادآوری SLA. هر ادعا با ردیف/خروجی واقعی سنجیده می‌شود.

const runId = randomUUID().slice(0, 8)
const jobName = `coverage_job_${runId}`
const failJob = `coverage_fail_${runId}`
const placementCode = `cov-wait-${runId}`
const requestEmail = `bg-${runId}@example.test`

let advertiserId
let campaignId
let creativeId
let placementId
let requestId

before(async () => {
  // یادآوری SLA فقط به اعضای فعال تیم می‌رود؛ تست روی دیتابیس تازه باید
  // گیرندهٔ خودش را بسازد تا به دادهٔ کلاستر توسعه وابسته نباشد.
  await query(
    `INSERT INTO users (email, display_name, password_hash, role, status)
     VALUES ($1, 'BG Team', 'scrypt$16384$8$1$c2FsdA==$aGFzaA==', 'moderator', 'active')
     ON CONFLICT (email) DO UPDATE SET role = 'moderator', status = 'active'`,
    [`bg-team-${runId}@example.test`],
  )
  const advertiser = await query(
    "INSERT INTO advertisers (name, contact_email) VALUES ($1, $2) RETURNING id",
    [`BG ${runId}`, requestEmail],
  )
  advertiserId = advertiser.rows[0].id
  const campaign = await query(
    `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at)
     VALUES ($1, $2, 'active', now() - interval '1 hour', now() + interval '1 day')
     RETURNING id`,
    [advertiserId, `BG campaign ${runId}`],
  )
  campaignId = campaign.rows[0].id
  const creative = await query(
    `INSERT INTO ad_creatives (campaign_id, type, title, is_active)
     VALUES ($1, 'text_link', $2, true) RETURNING id`,
    [campaignId, `BG creative ${runId}`],
  )
  creativeId = creative.rows[0].id
  const placement = await query(
    `INSERT INTO ad_placements (code, label_fa, max_items, is_active)
     VALUES ($1, $2, 1, true)
     RETURNING id`,
    [placementCode, `جایگاه ${runId}`],
  )
  placementId = placement.rows[0].id
  const request = await query(
    `INSERT INTO ad_requests
       (advertiser_name, contact_name, contact_email, message, status, created_at)
     VALUES ($1, 'تماس آزمون', $2, 'درخواست قدیمی', 'pending', now() - interval '3 days')
     RETURNING id`,
    [`BG request ${runId}`, requestEmail],
  )
  requestId = request.rows[0].id
})

after(async () => {
  await query('DELETE FROM notification_outbox WHERE recipient = $1', [requestEmail])
  await query('DELETE FROM ad_placement_waitlist WHERE creative_id = $1', [creativeId])
  await query('DELETE FROM ad_creative_placements WHERE creative_id = $1', [creativeId])
  await query('DELETE FROM ad_creatives WHERE id = $1', [creativeId])
  await query('DELETE FROM ad_campaigns WHERE id = $1', [campaignId])
  await query('DELETE FROM advertisers WHERE id = $1', [advertiserId])
  await query('DELETE FROM ad_placements WHERE id = $1', [placementId])
  await query('DELETE FROM ad_requests WHERE id = $1', [requestId])
  await query('DELETE FROM scheduled_jobs WHERE name = ANY($1)', [[jobName, failJob]])
  await closePool()
})

test('the registry exposes every scheduled job with a callable handler', async () => {
  const registry = createJobRegistry({ logger: { info() {}, warn() {} }, transport: { send: async () => {} } })
  assert.equal(registry.length, 16)
  assert.ok(registry.every((job) => typeof job.name === 'string' && job.name.length > 0))
  assert.ok(registry.every((job) => job.intervalMs >= 1000))
  assert.ok(registry.every((job) => typeof job.handler === 'function'))

  const ids = defaultWorkerId()
  assert.match(ids, /:\d+:[0-9a-f]{8}$/)
})

test('due jobs are claimed once, failure is recorded, and an empty registry is a no-op', async () => {
  await syncSchedules([{ name: jobName, intervalMs: 60_000 }])
  let calls = 0

  const [first, second] = await Promise.all([
    runDueJobs({
      jobs: [{ name: jobName, intervalMs: 60_000, handler: async () => { calls += 1 } }],
      workerId: `worker-${runId}`,
    }),
    runDueJobs({
      jobs: [{ name: jobName, intervalMs: 60_000, handler: async () => { calls += 1 } }],
      workerId: `worker-${runId}-b`,
    }),
  ])
  assert.equal(first.length + second.length, 1)
  assert.equal(calls, 1)

  await query(
    `INSERT INTO scheduled_jobs (name, interval_seconds, next_run_at)
     VALUES ($1, 60, now() - interval '1 second')
     ON CONFLICT (name) DO UPDATE SET next_run_at = now() - interval '1 second'`,
    [failJob],
  )
  const failed = await runDueJobs({
    jobs: [{ name: failJob, intervalMs: 60_000, handler: async () => { throw new Error('boom') } }],
    workerId: `worker-${runId}`,
  })
  assert.equal(failed.length, 1)
  assert.equal(failed[0].status, 'failed')
  assert.match(failed[0].error, /boom/)

  assert.deepEqual(await runDueJobs({ jobs: [], workerId: `worker-${runId}` }), [])
  assert.deepEqual(await runDueJobs({ workerId: `worker-${runId}` }), [])
})

test('startScheduler syncs, runs a tick once, serializes concurrent ticks and stops', async () => {
  const scheduled = `coverage_tick_${runId}`
  let calls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })

  const scheduler = startScheduler({
    jobs: [{
      name: scheduled,
      intervalMs: 60_000,
      handler: async () => {
        calls += 1
        await gate
        return { ok: true }
      },
    }],
    tickMs: 10,
    workerId: `tick-${runId}`,
    logger: { info() {}, warn() {} },
  })

  while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 5))
  const a = scheduler.tick()
  const b = scheduler.tick()
  release()
  const [firstResult, secondResult] = await Promise.all([a, b])
  assert.deepEqual(firstResult, secondResult)
  assert.equal(calls, 1)
  await scheduler.stop()
  assert.deepEqual(await scheduler.tick(), [])

  const { rows } = await query('SELECT interval_seconds FROM scheduled_jobs WHERE name = $1', [scheduled])
  assert.equal(Number(rows[0].interval_seconds), 60)
  await query('DELETE FROM scheduled_jobs WHERE name = $1', [scheduled])
})

test('startScheduler logs a failed tick instead of rejecting the process', async () => {
  await query(
    `INSERT INTO scheduled_jobs (name, interval_seconds, next_run_at)
     VALUES ($1, 60, now() - interval '1 second')
     ON CONFLICT (name) DO UPDATE SET next_run_at = now() - interval '1 second'`,
    [failJob],
  )
  const props = []
  const scheduler = startScheduler({
    jobs: [{
      name: failJob,
      intervalMs: 60_000,
      handler: async () => { throw new Error('tick boom') },
    }],
    tickMs: 60_000,
    workerId: `tick-fail-${runId}`,
    logger: { info() {}, warn(...args) { props.push(args) } },
  })
  await scheduler.tick()
  await scheduler.stop()
  assert.ok(props.length >= 1)
})

test('waitlist promotion activates exactly one waiting creative and is idempotent', async () => {
  await query(
    `INSERT INTO ad_placement_waitlist (creative_id, placement_id, campaign_id, status)
     VALUES ($1, $2, $3, 'waiting')`,
    [creativeId, placementId, campaignId],
  )

  const first = await promoteAdWaitlist({ logger: { info() {} } })
  assert.ok(first.checked >= 1)
  assert.equal(first.activated, 1)

  const placement = await query(
    'SELECT 1 FROM ad_creative_placements WHERE creative_id = $1 AND placement_id = $2',
    [creativeId, placementId],
  )
  assert.equal(placement.rowCount, 1)
  const waiting = await query('SELECT status FROM ad_placement_waitlist WHERE creative_id = $1', [creativeId])
  assert.equal(waiting.rows[0].status, 'activated')

  const second = await promoteAdWaitlist({ logger: { info() {} } })
  assert.equal(second.activated, 0)
})

test('stale ad requests produce one team reminder per day', async () => {
  const first = await remindStaleAdRequests({ logger: { info() {} } })
  assert.ok(first.reminded >= 1)
  assert.ok(first.recipients >= 1)

  const outbox = await query(
    'SELECT count(*)::int AS total FROM notification_outbox WHERE request_id = $1',
    [requestId],
  )
  assert.ok(Number(outbox.rows[0].total) >= 1)
  const reminded = await query('SELECT last_reminder_at FROM ad_requests WHERE id = $1', [requestId])
  assert.ok(reminded.rows[0].last_reminder_at)

  const second = await remindStaleAdRequests({ logger: { info() {} } })
  assert.equal(second.reminded, 0)
})

test('rollup and partition maintenance return real bounded results', async () => {
  const logger = { info() {} }
  const rollup = await runDailyRollup({ logger })
  assert.ok(rollup.days >= 0)
  assert.ok('from' in rollup && 'to' in rollup)

  const partitions = await runPartitionMaintenance({ logger })
  assert.ok(partitions.created >= 0)
  assert.ok(Array.isArray(partitions.dropped))
  assert.ok(Array.isArray(partitions.skippedUnrolled))
})
