import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'

// متریک/هشدار: شمارنده‌ها و هیستوگرام باید از برچسب مسیر الگو استفاده کنند
// (نه URL خام)، خروجی Prometheus قابل scrape باشد و هشدار موج ۴۲۹/p95 از
// آستانه‌های config پیروی کند.
process.env.METRICS_TOKEN = 'metrics-token-for-tests'

const {
  collectMetrics,
  evaluateRuntimeAlerts,
  latencyP95,
  metricsTokenMatches,
  prometheusText,
  rateLimitedInWindow,
  recordRateLimited,
  recordRequest,
  resetMetrics,
} = await import('../src/lib/metrics.js')
const { buildApp } = await import('../src/app.js')
const { config } = await import('../src/config.js')
const { closePool } = await import('../src/db/pool.js')

let app

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await app.close()
  await closePool()
})

test('شمارنده‌ی درخواست و هیستوگرام تأخیر با برچسب مسیر ثبت می‌شوند', () => {
  resetMetrics()
  recordRequest({ method: 'POST', route: '/api/auth/login', statusCode: 200, durationMs: 12 })
  recordRequest({ method: 'POST', route: '/api/auth/login', statusCode: 401, durationMs: 30 })
  recordRequest({ method: 'GET', route: '/api/news', statusCode: 200, durationMs: 2 })

  const snapshot = collectMetrics()
  const login200 = snapshot.requests.find(
    (item) => item.route === '/api/auth/login' && item.status === '200' && item.method === 'POST',
  )
  assert.equal(login200.count, 1)

  const loginLatency = snapshot.latency.find((item) => item.route === '/api/auth/login')
  assert.equal(loginLatency.count, 2)
  assert.equal(loginLatency.buckets.at(-1), 2, 'باکت +Inf همه‌ی نمونه‌ها را می‌شمارد')
  assert.ok(loginLatency.buckets[2] >= 1, 'تأخیر ۱۲ms در باکت ۲۵ms است')

  assert.equal(snapshot.window.samples, 3)
  assert.equal(typeof latencyP95(), 'number')
})

test('موج ۴۲۹ در پنجره شمرده می‌شود و هشدار می‌دهد', () => {
  resetMetrics()
  recordRateLimited({ route: '/api/auth/login' })
  recordRateLimited({ route: '/api/auth/login' })
  recordRateLimited({ route: '/api/media/ad-requests/images' })

  assert.equal(rateLimitedInWindow({ windowMinutes: 5 }), 3)
  const snapshot = collectMetrics()
  assert.equal(snapshot.rateLimited.find((item) => item.route === '/api/auth/login').count, 2)

  // زیر آستانه: هشدار موج نیست؛ روی آستانه: هشدار warning.
  const below = evaluateRuntimeAlerts({ rateLimitedAlert: 10, p95AlertMs: 5000, minSamples: 0 })
  assert.equal(below.some((alert) => alert.code === 'rate_limited_burst'), false)

  const alerts = evaluateRuntimeAlerts({ rateLimitedAlert: 3, p95AlertMs: 5000, minSamples: 0 })
  const burst = alerts.find((alert) => alert.code === 'rate_limited_burst')
  assert.ok(burst)
  assert.equal(burst.severity, 'warning')
  assert.equal(burst.rateLimited, 3)
  assert.match(burst.message, /۴۲۹/)
})

test('p95 بالا با نمونه‌ی کافی هشدار می‌دهد و با نمونه‌ی کم نه', () => {
  resetMetrics()
  for (let index = 0; index < 5; index += 1) {
    recordRequest({ method: 'GET', route: '/api/slow', statusCode: 200, durationMs: 2000 })
  }

  assert.equal(latencyP95(), 2000)
  // نمونه‌ها کمتر از حداقل است: هشدار تأخیر ساخته نمی‌شود.
  assert.equal(
    evaluateRuntimeAlerts({ rateLimitedAlert: 0, p95AlertMs: 500, minSamples: 100 }).some(
      (alert) => alert.code === 'latency_p95_high',
    ),
    false,
  )

  for (let index = 0; index < 100; index += 1) {
    recordRequest({ method: 'GET', route: '/api/slow', statusCode: 200, durationMs: 10 })
  }
  const p95 = latencyP95()
  assert.ok(p95 < 2000, 'نمونه‌های سریع p95 را پایین می‌آورند')

  resetMetrics()
  for (let index = 0; index < 120; index += 1) {
    recordRequest({ method: 'GET', route: '/api/slow', statusCode: 200, durationMs: 1500 })
  }
  const alerts = evaluateRuntimeAlerts({ rateLimitedAlert: 0, p95AlertMs: 1000, minSamples: 100 })
  const latency = alerts.find((alert) => alert.code === 'latency_p95_high')
  assert.ok(latency)
  assert.equal(latency.p95Ms, 1500)
  assert.equal(latency.samples, 120)
})

test('خروجی Prometheus شامل شمارنده، هیستوگرام، ۴۲۹ و نسخه است', () => {
  resetMetrics()
  recordRequest({ method: 'POST', route: '/api/auth/login', statusCode: 429, durationMs: 8 })
  recordRateLimited({ route: '/api/auth/login' })

  const text = prometheusText(collectMetrics(), { version: '1.2.3', pool: { total: 4, idle: 3, waiting: 0 } })
  assert.match(text, /# TYPE tillsamans_http_requests_total counter/)
  assert.match(
    text,
    /tillsamans_http_requests_total\{method="POST",route="\/api\/auth\/login",status="429"\} 1/,
  )
  assert.match(text, /tillsamans_http_request_duration_ms_bucket\{route="\/api\/auth\/login",le="\+Inf"\} 1/)
  assert.match(text, /tillsamans_rate_limited_total\{route="\/api\/auth\/login"\} 1/)
  assert.match(text, /tillsamans_build_info\{version="1\.2\.3"\} 1/)
  assert.match(text, /tillsamans_db_pool_connections\{state="total"\} 4/)
  assert.ok(text.endsWith('\n'))
})

test('مقایسه‌ی توکن ثابت‌زمان است و طول متفاوت را رد می‌کند', () => {
  assert.equal(metricsTokenMatches('secret-token', 'secret-token'), true)
  assert.equal(metricsTokenMatches('secret-toke', 'secret-token'), false)
  assert.equal(metricsTokenMatches('', 'secret-token'), false)
  assert.equal(metricsTokenMatches('whatever', ''), false)
})

test('GET /api/metrics بدون توکن درست ۴۰۱ می‌دهد و با توکن متن Prometheus برمی‌گرداند', async () => {
  assert.equal(config.metrics.token, 'metrics-token-for-tests')

  const anonymous = await app.inject({ method: 'GET', url: '/api/metrics' })
  assert.equal(anonymous.statusCode, 401)
  assert.equal(anonymous.json().code, 'unauthorized')

  const wrong = await app.inject({
    method: 'GET',
    url: '/api/metrics',
    headers: { authorization: 'Bearer wrong-token' },
  })
  assert.equal(wrong.statusCode, 401)

  const authorized = await app.inject({
    method: 'GET',
    url: '/api/metrics',
    headers: { authorization: `Bearer ${config.metrics.token}` },
  })
  assert.equal(authorized.statusCode, 200)
  assert.match(authorized.headers['content-type'], /text\/plain/)
  assert.equal(authorized.headers['cache-control'], 'no-store')
  assert.match(authorized.body, /tillsamans_http_requests_total/)
  assert.match(authorized.body, /tillsamans_latency_p95_ms/)

  const viaHeader = await app.inject({
    method: 'GET',
    url: '/api/metrics',
    headers: { 'x-metrics-token': config.metrics.token },
  })
  assert.equal(viaHeader.statusCode, 200)
})
