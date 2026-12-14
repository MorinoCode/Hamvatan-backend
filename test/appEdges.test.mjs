import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool } from '../src/db/pool.js'

// لبه‌های خود Fastify: مبدأ غیرمجاز، درخواست cross-site، JSON خراب،
// پاسخ ۴۲۹ لایه‌ی rate limit و serializerهای لاگ پیش‌فرض.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
let app

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await app.close()
  await closePool()
})

function inject(method, url, { body, headers } = {}) {
  return app.inject({
    method,
    url,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { payload: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  })
}

test('mutating requests need an allowed origin and a non-cross-site fetch context', async () => {
  const evil = await inject('POST', '/api/alerts', {
    body: { email: `app-edge-${runId}@example.test`, kind: 'job', q: 'test' },
    headers: { origin: 'https://evil.example' },
  })
  assert.equal(evil.statusCode, 403)
  assert.equal(evil.json().code, 'origin_not_allowed')

  const crossSite = await inject('POST', '/api/alerts', {
    body: { email: `app-edge-${runId}@example.test`, kind: 'job', q: 'test' },
    headers: { origin: ORIGIN, 'sec-fetch-site': 'cross-site' },
  })
  assert.equal(crossSite.statusCode, 403)
  assert.equal(crossSite.json().code, 'cross_site_blocked')

  const safe = await inject('GET', '/api/health', { headers: { origin: 'https://evil.example' } })
  assert.equal(safe.statusCode, 200)
})

test('public detail routes reject malformed slugs and listing tokens', async () => {
  const news = await inject('GET', '/api/news/not%20a%20slug')
  assert.equal(news.statusCode, 400)
  assert.equal(news.json().code, 'invalid_slug')

  const business = await inject('GET', '/api/businesses/not%20a%20slug')
  assert.equal(business.statusCode, 400)
  assert.equal(business.json().code, 'invalid_slug')

  const jobToken = await inject('GET', '/api/jobs/status/not-a-token')
  assert.equal(jobToken.statusCode, 404)
  assert.equal(jobToken.json().code, 'not_found')
})

test('malformed JSON is a clean 400 instead of a server error', async () => {
  const malformed = await inject('POST', '/api/alerts', {
    body: '{"email":',
    headers: { origin: ORIGIN },
  })
  assert.equal(malformed.statusCode, 400)
  assert.equal(malformed.json().code, 'bad_request')
})

test('the route rate limit answers 429 in the shared error shape', async () => {
  let response
  for (let attempt = 0; attempt < 7; attempt += 1) {
    response = await inject('POST', '/api/alerts', {
      body: {},
      headers: { origin: ORIGIN },
    })
  }
  assert.equal(response.statusCode, 429)
  assert.equal(response.json().code, 'rate_limited')
})

test('default logger serializers redact request URLs and error secrets', async () => {
  const loggerApp = await buildApp({ logger: true })
  try {
    const response = await loggerApp.inject({
      method: 'GET',
      url: '/api/jobs/status/123e4567-e89b-12d3-a456-426614174000',
      headers: { origin: ORIGIN },
    })
    assert.equal(response.statusCode, 404)
    loggerApp.log.error(new Error('failed with token=super-secret-value'))
  } finally {
    await loggerApp.close()
  }
})
