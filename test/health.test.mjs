import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool } from '../src/db/pool.js'
import { collectReadiness, livenessPayload } from '../src/lib/health.js'
import { APP_VERSION } from '../src/lib/version.js'

const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

// liveness به دیتابیس وابسته نیست؛ readiness اتصال/تأخیر و بک‌لاگ‌ها را برمی‌گرداند
// و در قطعی دیتابیس تمیز (بدون stack و با ۵۰۳) گزارش می‌دهد.

test('liveness payload does not depend on the database', () => {
  const now = new Date('2026-01-01T00:00:00.000Z')
  const payload = livenessPayload({ uptimeSeconds: 12.6, now })
  assert.deepEqual(payload, {
    status: 'ok',
    version: packageVersion,
    uptimeSeconds: 13,
    checkedAt: '2026-01-01T00:00:00.000Z',
  })
  assert.equal(APP_VERSION, packageVersion, 'نسخه health از package.json می‌آید')
  assert.match(APP_VERSION, /^\d+\.\d+\.\d+$/)
})

test('readiness reports db latency, review-queue depth and outbox backlog from the database', async () => {
  const payload = await collectReadiness()

  assert.equal(payload.status, 'ok')
  assert.equal(payload.version, packageVersion)
  assert.equal(payload.db.status, 'up')
  assert.equal(typeof payload.db.latencyMs, 'number')
  assert.ok(payload.db.latencyMs >= 0)
  assert.equal(typeof payload.queue.pending, 'number')
  assert.equal(typeof payload.queue.needsInfo, 'number')
  assert.equal(typeof payload.outbox.queued, 'number')
  assert.equal(typeof payload.outbox.failed, 'number')
  assert.ok('oldestQueuedLagSeconds' in payload.outbox)
  assert.ok('oldestOpenAgeSeconds' in payload.queue)
  assert.ok(['ok', 'breached'].includes(payload.slo.status))
  assert.equal(typeof payload.slo.queues.adRequests.targetSeconds, 'number')
  assert.ok(
    payload.slo.queues.listings.oldestAgeSeconds === null ||
      typeof payload.slo.queues.listings.oldestAgeSeconds === 'number',
  )
  assert.equal(typeof payload.slo.queues.outbox.targetSeconds, 'number')
  assert.ok(Array.isArray(payload.slo.alerts))

  // هیچ فیلد حساسی در پاسخ سلامت نیست.
  const serialized = JSON.stringify(payload)
  assert.doesNotMatch(serialized, /recipient|publicToken|email|@/)
})

test('readiness degrades cleanly when the database is unreachable', async () => {
  const payload = await collectReadiness({
    runQuery: async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:5432')
    },
  })

  assert.equal(payload.status, 'degraded')
  assert.deepEqual(payload.db, { status: 'down', latencyMs: null, code: 'db_unreachable' })
  assert.equal(payload.queue, null)
  assert.equal(payload.outbox, null)
  assert.equal(payload.slo, null)

  const serialized = JSON.stringify(payload)
  assert.doesNotMatch(serialized, /ECONNREFUSED|stack|at .*health\.js/)
})

test('GET /api/health/live and /api/health/ready return distinct payloads', async () => {
  const app = await buildApp({ logger: false })
  try {
    const live = await app.inject({ method: 'GET', url: '/api/health/live' })
    assert.equal(live.statusCode, 200)
    const liveBody = live.json()
    assert.equal(liveBody.status, 'ok')
    assert.equal(typeof liveBody.uptimeSeconds, 'number')
    assert.equal(liveBody.db, undefined)

    const ready = await app.inject({ method: 'GET', url: '/api/health/ready' })
    assert.equal(ready.statusCode, 200)
    const readyBody = ready.json()
    assert.equal(readyBody.status, 'ok')
    assert.equal(readyBody.version, packageVersion)
    assert.equal(readyBody.db.status, 'up')
    assert.equal(typeof readyBody.db.latencyMs, 'number')
    assert.equal(typeof readyBody.queue.pending, 'number')
    assert.equal(typeof readyBody.outbox.queued, 'number')
    assert.equal(typeof readyBody.slo.status, 'string')

    // alias قبلی هم همان readiness را می‌دهد تا مصرف‌کننده‌های قدیمی نشکنند.
    const alias = await app.inject({ method: 'GET', url: '/api/health' })
    assert.equal(alias.statusCode, 200)
    assert.equal(alias.json().db.status, 'up')

    // بدون METRICS_TOKEN مسیر متریک وجود ندارد (۴۰۴)، نه اینکه داده بدهد.
    const metrics = await app.inject({ method: 'GET', url: '/api/metrics' })
    assert.equal(metrics.statusCode, 404)
  } finally {
    await app.close()
  }
})

test.after(async () => {
  await closePool()
})
