import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { closePool } from '../src/db/pool.js'
import {
  createConcurrencyLimiter,
  createReportGuard,
  createTtlCache,
  ReportBusyError,
  withReportTransaction,
} from '../src/lib/reportGuard.js'

// محافظ گزارش: سقف هم‌زمانی، صف کوتاه با مهلت، تراکنش فقط-خواندنی با timeout
// کوتاه و کش کوتاه. هدف این است که یک مدیر (یا اسکریپت) نتواند با گزارش‌های
// سنگین pool را پر کند و بقیه‌ی API را بخواباند.

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('سقف هم‌زمانی رعایت می‌شود و صف با مهلت به ReportBusyError می‌رسد', async () => {
  const limiter = createConcurrencyLimiter({ max: 2, queueTimeoutMs: 80 })
  const gate = deferred()

  const first = limiter.run(() => gate.promise)
  const second = limiter.run(() => gate.promise)
  assert.equal(limiter.active, 2)

  await assert.rejects(() => limiter.run(async () => 'third'), ReportBusyError)
  assert.equal(limiter.waiting, 0)

  gate.resolve('ok')
  assert.deepEqual(await Promise.all([first, second]), ['ok', 'ok'])
  assert.equal(limiter.active, 0)

  // جای خالی آزاد شد؛ درخواست بعدی اجرا می‌شود.
  assert.equal(await limiter.run(async () => 'next'), 'next')
})

test('درخواستی که در صف می‌ماند وقتی جا باز شد اجرا می‌شود', async () => {
  const limiter = createConcurrencyLimiter({ max: 1, queueTimeoutMs: 1000 })
  const gate = deferred()

  const running = limiter.run(() => gate.promise)
  const queued = limiter.run(async () => 'queued-done')
  assert.equal(limiter.waiting, 1)

  gate.resolve('first')
  assert.equal(await running, 'first')
  assert.equal(await queued, 'queued-done')
  assert.equal(limiter.active, 0)
})

test('صفر بودن صف، درخواست اضافه را فوراً رد می‌کند', async () => {
  const limiter = createConcurrencyLimiter({ max: 1, queueTimeoutMs: 0 })
  const gate = deferred()
  const running = limiter.run(() => gate.promise)

  await assert.rejects(() => limiter.run(async () => 'x'), ReportBusyError)
  gate.resolve('done')
  await running
})

test('کش کوتاه مقدار را نگه می‌دارد و بعد از TTL دور می‌ریزد', () => {
  let now = 1_000
  const cache = createTtlCache({ ttlMs: 500, now: () => now })
  cache.set('k', { value: 1 })
  assert.deepEqual(cache.get('k'), { value: 1 })

  now += 400
  assert.deepEqual(cache.get('k'), { value: 1 })

  now += 200
  assert.equal(cache.get('k'), undefined)
  assert.equal(cache.size, 0)

  // ظرفیت محدود: قدیمی‌ترین کلید حذف می‌شود.
  const small = createTtlCache({ ttlMs: 1000, maxEntries: 2, now: () => now })
  small.set('a', 1)
  small.set('b', 2)
  small.set('c', 3)
  assert.equal(small.get('a'), undefined)
  assert.equal(small.get('c'), 3)
})

test('تراکنش گزارش فقط-خواندنی است و timeout کوتاه را اعمال می‌کند', async () => {
  await assert.rejects(
    () =>
      withReportTransaction({ statementTimeoutMs: 100 }, async (client) =>
        client.query('SELECT pg_sleep(1)'),
      ),
    /مهلت اجرا/,
  )

  await assert.rejects(
    () =>
      withReportTransaction({}, async (client) =>
        client.query("INSERT INTO rate_limit_counters (namespace, bucket_key, hits, reset_at) VALUES ('ro', 'ro', 1, now())"),
      ),
    (error) => error.code === '25006',
  )

  const ok = await withReportTransaction({}, async (client) => {
    const { rows } = await client.query('SELECT 1 + 1 AS value')
    return rows[0].value
  })
  assert.equal(ok, 2)
})

test('گزارش کش می‌شود و خطای ظرفیت به ۵۰۳ تمیز تبدیل می‌شود', async () => {
  let calls = 0
  const guard = createReportGuard({ maxConcurrent: 1, queueTimeoutMs: 30, cacheTtlMs: 5000 })

  const first = await guard.run('2026-01-01|2026-01-31|', async () => {
    calls += 1
    return { totals: { impressions: 10 } }
  })
  assert.deepEqual(first, { totals: { impressions: 10 } })

  const second = await guard.run('2026-01-01|2026-01-31|', async () => {
    calls += 1
    return { totals: { impressions: 99 } }
  })
  assert.deepEqual(second, first, 'پاسخ تکراری از کش می‌آید')
  assert.equal(calls, 1)

  // اشغال تنها جای خالی و مهلت کوتاه: درخواست دوم باید ۵۰۳ بگیرد.
  const busy = createReportGuard({ maxConcurrent: 1, queueTimeoutMs: 20, cacheTtlMs: 0 })
  const gate = deferred()
  const running = busy.run('a', () => gate.promise)
  await assert.rejects(
    () => busy.run('b', async () => 'never'),
    (error) => {
      assert.ok(error instanceof Error)
      assert.equal(error.statusCode, 503)
      assert.equal(error.code, 'report_busy')
      assert.equal(error.headers['Retry-After'], '2')
      return true
    },
  )
  gate.resolve('done')
  await running
})

after(async () => {
  await closePool()
})
