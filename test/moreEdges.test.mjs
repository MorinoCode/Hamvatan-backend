import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, pool, query } from '../src/db/pool.js'
import {
  createConcurrencyLimiter,
  createReportGuard,
  createTtlCache,
  ReportBusyError,
  ReportTimeoutError,
  withReportTransaction,
} from '../src/lib/reportGuard.js'

// لبه‌های چت/هشدار و محافظ گزارش. مسیر چت کامل از API واقعی آزمون می‌شود؛
// محافظ گزارش با اتصال جعلی کنترل‌شده (نه mock دیتابیس محصول) سنجیده می‌شود.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)

let app

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await query('DELETE FROM saved_search_alerts WHERE email = $1', [`chat-edge-${runId}@example.test`])
  await app.close()
  await closePool()
})

async function inject(method, url, payload) {
  return app.inject({
    method,
    url,
    headers: {
      origin: ORIGIN,
      ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(payload !== undefined ? { payload } : {}),
  })
}

test('chat API answers real messages and rejects empty/oversized input', async () => {
  const answer = await inject('POST', '/api/chat', { message: 'چطور آگهی ثبت کنم؟' })
  assert.equal(answer.statusCode, 200, answer.body)
  assert.equal(answer.headers['cache-control'], 'no-store')
  const body = answer.json()
  assert.equal(typeof body.reply, 'string')
  assert.ok(body.reply.length > 0)
  assert.equal(typeof body.intent, 'string')

  const tooShort = await inject('POST', '/api/chat', { message: 'a' })
  assert.equal(tooShort.statusCode, 422)
  assert.ok(tooShort.json().fields.message)

  const tooLong = await inject('POST', '/api/chat', { message: 'x'.repeat(4001) })
  assert.equal(tooLong.statusCode, 422)

  const missing = await inject('POST', '/api/chat', {})
  assert.equal(missing.statusCode, 422)
})

test('alert registration rejects an unknown category and malformed management tokens', async () => {
  const badCategory = await inject('POST', '/api/alerts', {
    email: `chat-edge-${runId}@example.test`,
    kind: 'job',
    categorySlug: 'not-a-real-category',
  })
  assert.equal(badCategory.statusCode, 422)
  assert.ok(badCategory.json().fields.categorySlug)

  const badToken = await inject('GET', '/api/alerts/not-a-token')
  assert.equal(badToken.statusCode, 404)

  const badUnsubscribe = await inject('POST', '/api/alerts/not-a-token/unsubscribe')
  assert.equal(badUnsubscribe.statusCode, 404)
})

test('concurrency limiter queues, times out and releases capacity', async () => {
  const noQueue = createConcurrencyLimiter({ max: 1, queueTimeoutMs: 0 })
  let release
  const held = noQueue.run(
    () =>
      new Promise((resolve) => {
        release = resolve
      }),
  )
  await assert.rejects(() => noQueue.run(async () => 1), ReportBusyError)
  release('done')
  assert.equal(await held, 'done')

  const shortQueue = createConcurrencyLimiter({ max: 1, queueTimeoutMs: 5 })
  let release2
  const held2 = shortQueue.run(
    () =>
      new Promise((resolve) => {
        release2 = resolve
      }),
  )
  await assert.rejects(() => shortQueue.run(async () => 2), ReportBusyError)
  release2('ok')
  assert.equal(await held2, 'ok')

  const queued = createConcurrencyLimiter({ max: 1, queueTimeoutMs: 100 })
  let release3
  const first = queued.run(
    () =>
      new Promise((resolve) => {
        release3 = resolve
      }),
  )
  const second = queued.run(async () => 'second')
  assert.equal(queued.waiting, 1)
  release3('first')
  assert.equal(await first, 'first')
  assert.equal(await second, 'second')
  assert.equal(queued.active, 0)
})

test('TTL cache expires entries, evicts the oldest and honors clear', () => {
  let now = 0
  const cache = createTtlCache({ ttlMs: 10, maxEntries: 2, now: () => now })
  cache.set('a', 1)
  cache.set('b', 2)
  now = 5
  assert.equal(cache.get('a'), 1)
  cache.set('c', 3)
  assert.equal(cache.size, 2)
  assert.equal(cache.get('a'), undefined)
  assert.equal(cache.get('b'), 2)
  now = 20
  assert.equal(cache.get('a'), undefined)
  cache.clear()
  assert.equal(cache.size, 0)

  const disabled = createTtlCache({ ttlMs: 0 })
  disabled.set('x', 1)
  assert.equal(disabled.get('x'), undefined)
})

test('report transaction rolls back, maps query cancellation and releases the client', async () => {
  const calls = []
  const client = {
    query: async (sql) => {
      calls.push(sql)
    },
    release: () => calls.push('release'),
  }
  const result = await withReportTransaction({ connect: async () => client, statementTimeoutMs: 50 }, async () => 'value')
  assert.equal(result, 'value')
  assert.deepEqual(calls, ['BEGIN READ ONLY', "SELECT set_config('statement_timeout', $1, true)", 'COMMIT', 'release'])

  const canceled = {
    query: async (sql) => {
      if (sql === 'BEGIN READ ONLY') return
      if (sql === 'ROLLBACK') return
      throw Object.assign(new Error('cancel'), { code: '57014' })
    },
    release() {},
  }
  await assert.rejects(
    () => withReportTransaction({ connect: async () => canceled, statementTimeoutMs: 1 }, async () => 'x'),
    ReportTimeoutError,
  )

  const rollbackFails = {
    query: async (sql) => {
      if (sql === 'BEGIN READ ONLY') return
      if (sql === 'ROLLBACK') throw new Error('rollback failed')
      throw new Error('task failed')
    },
    release() {},
  }
  await assert.rejects(
    () => withReportTransaction({ connect: async () => rollbackFails }, async () => 'x'),
    /task failed/,
  )
})

test('report guard caches, serializes and translates busy/timeout to 503', async () => {
  let taskCalls = 0
  const connect = async () => ({
    query: async () => {},
    release() {},
  })
  const guard = createReportGuard({
    maxConcurrent: 1,
    queueTimeoutMs: 1,
    cacheTtlMs: 60_000,
    statementTimeoutMs: 10,
    connect,
  })
  const first = await guard.run('k', async () => {
    taskCalls += 1
    return 42
  })
  const second = await guard.run('k', async () => {
    taskCalls += 1
    return 43
  })
  assert.equal(first, 42)
  assert.equal(second, 42)
  assert.equal(taskCalls, 1)

  const timeoutConnect = async () => ({
    query: async (sql) => {
      if (sql === 'BEGIN READ ONLY' || sql === 'ROLLBACK') return
      throw Object.assign(new Error('cancel'), { code: '57014' })
    },
    release() {},
  })
  const timeoutGuard = createReportGuard({
    maxConcurrent: 8,
    queueTimeoutMs: 0,
    cacheTtlMs: 0,
    connect: timeoutConnect,
  })
  const timeout = await timeoutGuard.run('x', async () => 'never').catch((error) => error)
  assert.equal(timeout.statusCode, 503)
  assert.equal(timeout.code, 'report_timeout')
  assert.equal(timeout.headers['Retry-After'], '2')

  // اولین تسک را نگه می‌داریم تا دومی به سقف هم‌زمانی بخورد.
  let release
  const busyGuard = createReportGuard({
    maxConcurrent: 1,
    queueTimeoutMs: 1,
    cacheTtlMs: 0,
    connect: async () => ({
      query: async () => {},
      release() {},
    }),
  })
  const held = busyGuard.run('held', () =>
    new Promise((resolve) => {
      release = resolve
    }),
  )
  const busy = await busyGuard.run('other', async () => 'x').catch((error) => error)
  assert.equal(busy.statusCode, 503)
  assert.equal(busy.code, 'report_busy')
  release('done')
  await held

  const rawGuard = createReportGuard({
    maxConcurrent: 1,
    queueTimeoutMs: 0,
    cacheTtlMs: 0,
    connect: async () => ({ query: async () => {}, release() {} }),
  })
  await assert.rejects(
    () => rawGuard.run('raw', async () => {
      throw new Error('report task failed')
    }),
    /report task failed/,
  )
})

test('the pool error listener logs without crashing the process', () => {
  assert.doesNotThrow(() => pool.emit('error', new Error('idle client failed')))
})
