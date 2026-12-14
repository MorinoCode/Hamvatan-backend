import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closePool, query } from '../src/db/pool.js'
import { collectReadiness, evaluateQueueSlo, sloAlertReport } from '../src/lib/health.js'

// SLO سن صف از همان readiness خوانده می‌شود، ولی وضعیت سرویس را خراب نمی‌کند:
// صف قدیمی یعنی کار تیم عقب افتاده، نه این‌که API ناآماده است. مسیر
// `/api/health/slo` همان سیگنال را به شکل ۲۰۰/۵۰۳ برای مانیتور می‌دهد.

const runId = randomUUID().slice(0, 8)
const marker = `SLO ${runId}`

test('queue age SLO is ok below the target and for empty queues', () => {
  const slo = evaluateQueueSlo({
    queueAgeSeconds: 60,
    outboxAgeSeconds: 60,
    ages: { adRequests: null, listings: 59, outbox: 0 },
    checkedAt: new Date('2026-01-01T00:00:00.000Z'),
  })

  assert.equal(slo.status, 'ok')
  assert.deepEqual(slo.alerts, [])
  assert.equal(slo.queues.adRequests.status, 'ok')
  assert.equal(slo.queues.adRequests.oldestAgeSeconds, null)
  assert.equal(slo.queues.listings.status, 'ok')
  assert.equal(slo.queues.outbox.status, 'ok')
  assert.equal(slo.checkedAt, '2026-01-01T00:00:00.000Z')
})

test('every queue at or past its target produces one explicit alert', () => {
  const slo = evaluateQueueSlo({
    queueAgeSeconds: 86_400,
    outboxAgeSeconds: 120,
    ages: { adRequests: 86_400, listings: 90_000, outbox: 120 },
  })

  assert.equal(slo.status, 'breached')
  assert.deepEqual(
    slo.alerts.map((alert) => alert.code),
    ['ad_request_queue_age_slo', 'listing_queue_age_slo', 'outbox_queue_age_slo'],
  )
  assert.equal(slo.alerts[0].severity, 'warning')
  assert.equal(slo.alerts[2].severity, 'critical')
  assert.equal(slo.alerts[1].oldestAgeSeconds, 90_000)
  assert.equal(slo.alerts[1].targetSeconds, 86_400)
  assert.match(slo.alerts[1].message, /SLO/)
})

test('the alert report marks an unmeasurable SLO as unknown, not ok', () => {
  const report = sloAlertReport({
    status: 'degraded',
    checkedAt: '2026-01-01T00:00:00.000Z',
    slo: null,
  })

  assert.equal(report.status, 'unknown')
  assert.deepEqual(report.queues, null)
  assert.equal(report.alerts[0].code, 'slo_unavailable')
})

test('real old rows reach readiness and the alert endpoint without degrading readiness', async () => {
  const app = await buildApp({ logger: false })
  const requestId = await insertOldRequest()
  const classifiedId = await insertOldClassified()
  const outboxId = await insertOldOutbox()

  try {
    const ready = await app.inject({ method: 'GET', url: '/api/health/ready' })
    assert.equal(ready.statusCode, 200, 'عبور از SLO آمادگی سرویس را ۵۰۳ نمی‌کند')
    const body = ready.json()
    assert.equal(body.status, 'ok')
    assert.equal(body.slo.status, 'breached')
    assert.equal(body.slo.queues.adRequests.status, 'breached')
    assert.equal(body.slo.queues.listings.status, 'breached')
    assert.equal(body.slo.queues.outbox.status, 'breached')
    assert.ok(body.slo.queues.adRequests.oldestAgeSeconds >= config.slo.queueAgeSeconds)

    const codes = new Set(body.slo.alerts.map((alert) => alert.code))
    for (const code of ['ad_request_queue_age_slo', 'listing_queue_age_slo', 'outbox_queue_age_slo']) {
      assert.ok(codes.has(code), `هشدار ${code} در readiness هست`)
    }

    const alert = await app.inject({ method: 'GET', url: '/api/health/slo' })
    assert.equal(alert.statusCode, 503)
    const report = alert.json()
    assert.equal(report.status, 'alert')
    assert.ok(report.alerts.some((item) => item.code === 'outbox_queue_age_slo'))
    assert.equal(report.queues.outbox.status, 'breached')
  } finally {
    await query('DELETE FROM notification_outbox WHERE id = $1', [outboxId])
    await query('DELETE FROM classified_ads WHERE id = $1', [classifiedId])
    await query('DELETE FROM ad_requests WHERE id = $1', [requestId])
    await app.close()
  }
})

async function insertOldRequest() {
  const ageSeconds = config.slo.queueAgeSeconds + 60
  const { rows } = await query(
    `INSERT INTO ad_requests
       (advertiser_name, contact_name, contact_email, placement_code, type,
        title, target_url, created_at)
     VALUES ($1, 'آزمون SLO', $2, 'home-hero', 'text_link',
             'درخواست قدیمی SLO', 'https://example.test/slo', now() - make_interval(secs => $3::int))
     RETURNING id`,
    [marker, `slo-${runId}@example.test`, ageSeconds],
  )
  return rows[0].id
}

async function insertOldClassified() {
  const ageSeconds = config.slo.queueAgeSeconds + 60
  const { rows } = await query(
    `INSERT INTO classified_ads
       (slug, category_id, title, description, price_type, contact_email, status, created_at)
     VALUES ($1, (SELECT id FROM classified_categories ORDER BY id LIMIT 1),
             'آگهی قدیمی SLO', 'توضیح آزمون', 'free', $2,
             'pending_review', now() - make_interval(secs => $3::int))
     RETURNING id`,
    [`slo-${runId}`, `slo-${runId}@example.test`, ageSeconds],
  )
  return rows[0].id
}

async function insertOldOutbox() {
  const ageSeconds = config.slo.outboxAgeSeconds + 60
  const { rows } = await query(
    `INSERT INTO notification_outbox (recipient, template, payload, status, created_at)
     VALUES ($1, 'request_approved', $2::jsonb, 'queued', now() - make_interval(secs => $3::int))
     RETURNING id`,
    [`slo-${runId}@example.test`, JSON.stringify({ marker }), ageSeconds],
  )
  return rows[0].id
}

test.after(async () => {
  await closePool()
})
