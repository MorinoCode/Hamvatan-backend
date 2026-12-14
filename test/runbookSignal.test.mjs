import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { config } from '../src/config.js'
import { closePool, query } from '../src/db/pool.js'
import { collectReadiness } from '../src/lib/health.js'
import { dispatchOutboxBatch } from '../src/lib/outbox.js'

// سیگنال بک‌لاگ باید از مسیر واقعی dispatcher تولید شود و readiness همان مقدار را
// با اعداد سالم گزارش کند (نه فیلد دست‌ساز).

const marker = randomUUID()
const logger = { info() {}, warn() {} }

test('a real retry leaves an outbox backlog that readiness reports with sane values', async () => {
  const before = await collectReadiness()
  assert.equal(before.status, 'ok')

  const inserted = await query(
    `INSERT INTO notification_outbox (request_id, recipient, template, payload, created_at)
     VALUES (NULL, $1, 'request_approved', $2::jsonb, now() - interval '10 minutes')
     RETURNING id`,
    [
      'signal@example.test',
      JSON.stringify({
        marker,
        title: 'سیگنال آزمون',
        placement: 'home-hero',
        publicToken: '22222222-2222-2222-2222-222222222222',
      }),
    ],
  )
  const id = String(inserted.rows[0].id)

  // ارسال واقعی شکست می‌خورد → ردیف با backoff در صف می‌ماند.
  const dispatch = await dispatchOutboxBatch({
    transport: {
      name: 'failing',
      async send() {
        throw new Error('smtp unavailable')
      },
    },
    onlyIds: [id],
    maxAttempts: 5,
    retryBaseMs: 10 * 60 * 1000,
    logger,
  })
  assert.deepEqual(dispatch, { claimed: 1, sent: 0, failed: 0, skipped: 0, retried: 1 })

  const after = await collectReadiness()
  assert.equal(after.status, 'ok')
  assert.equal(after.outbox.queued, before.outbox.queued + 1, 'یک ردیف به بک‌لاگ اضافه شده است')
  assert.ok(after.outbox.oldestQueuedLagSeconds >= 600, 'عمر قدیمی‌ترین ردیف حدود ۱۰ دقیقه است')
  assert.ok(Number.isInteger(after.outbox.failed) && after.outbox.failed >= 0)

  // آستانه‌ی RUNBOOK (دو برابر interval) با همین مقدار واقعی فعال می‌شود.
  const lagAlertSeconds = Math.round((config.notifications.intervalMs / 1000) * 2)
  assert.ok(
    after.outbox.oldestQueuedLagSeconds >= lagAlertSeconds,
    'بک‌لاگ از آستانه هشدار عبور کرده است',
  )

  await query("DELETE FROM notification_outbox WHERE payload->>'marker' = $1", [marker])
  await closePool()
})
