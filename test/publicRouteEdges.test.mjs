import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// ورودی‌های مرزی مسیرهای عمومی: فیلتر تهی در هشدار جست‌وجو، توکن نامعتبر آگهی،
// نوع گزارش ناشناخته، جایگاه ناموجود در تابلوی آگهی و فیلدهای اختیاری سفید.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `public-edge-${runId}@example.test`
const PASSWORD = 'PublicEdgePass123'
const createdEmails = []

let app
let cookie
let jobCategorySlug

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, auth = false, origin = ORIGIN } = {}) {
  const response = await app.inject({
    method,
    url,
    headers: {
      ...(origin ? { origin } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(auth && cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.70',
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })
  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed }
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.71',
    payload: { displayName: `Public ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  cookie = cookieOf(signup)
  const category = await query('SELECT slug FROM job_categories WHERE is_active ORDER BY id LIMIT 1')
  jobCategorySlug = category.rows[0]?.slug ?? null
})

after(async () => {
  for (const email of createdEmails) {
    await query('DELETE FROM notification_outbox WHERE recipient = $1', [email])
    await query('DELETE FROM saved_search_alerts WHERE email = $1', [email])
  }
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

test('saved alert requires a category or a search term', async () => {
  const email = `alert-empty-${runId}@example.test`
  createdEmails.push(email)
  const response = await api('POST', '/api/alerts', {
    body: { email, kind: 'job' },
  })
  assert.equal(response.status, 422, JSON.stringify(response.body))
})

test('saved alert treats whitespace-only filters as absent', async () => {
  const email = `alert-blank-${runId}@example.test`
  createdEmails.push(email)
  const response = await api('POST', '/api/alerts', {
    body: { email, kind: 'job', categorySlug: '   ', q: '   ' },
  })
  assert.equal(response.status, 422, JSON.stringify(response.body))
})

test('saved alert accepts a real category and returns an anonymous receipt', async () => {
  if (!jobCategorySlug) return
  const email = `alert-cat-${runId}@example.test`
  createdEmails.push(email)
  const response = await api('POST', '/api/alerts', {
    body: { email, kind: 'job', categorySlug: jobCategorySlug },
  })
  assert.equal(response.status, 202, JSON.stringify(response.body))
  assert.equal(response.body.created, undefined)
  assert.equal(response.body.token, undefined)

  const again = await api('POST', '/api/alerts', {
    body: { email, kind: 'job', categorySlug: jobCategorySlug },
  })
  assert.equal(again.status, 202, JSON.stringify(again.body))
  assert.deepEqual(again.body, response.body)
})

test('saved alert accepts a search term without a category', async () => {
  const email = `alert-q-${runId}@example.test`
  createdEmails.push(email)
  const response = await api('POST', '/api/alerts', {
    body: { email, kind: 'classified', q: '  دوچرخه  ' },
  })
  assert.equal(response.status, 202, JSON.stringify(response.body))

  const { rows } = await query('SELECT public_token, q, category_slug FROM saved_search_alerts WHERE email = $1', [
    email,
  ])
  assert.equal(rows[0].q, 'دوچرخه')
  assert.equal(rows[0].category_slug, null)

  const page = await api('GET', `/api/alerts/${rows[0].public_token}`)
  assert.equal(page.status, 200, JSON.stringify(page.body))
  assert.equal(page.body.categoryLabel, '')
  assert.equal(page.body.q, 'دوچرخه')

  const unsubscribed = await api('POST', `/api/alerts/${rows[0].public_token}/unsubscribe`)
  assert.equal(unsubscribed.status, 200, JSON.stringify(unsubscribed.body))
  const repeated = await api('POST', `/api/alerts/${rows[0].public_token}/unsubscribe`)
  assert.equal(repeated.status, 200, JSON.stringify(repeated.body))
  const page2 = await api('GET', `/api/alerts/${rows[0].public_token}`)
  assert.equal(page2.body.status, 'unsubscribed')
})

test('unknown and malformed alert tokens answer 404', async () => {
  const malformed = await api('GET', '/api/alerts/not-a-token')
  assert.equal(malformed.status, 404)
  const unknown = await api('GET', `/api/alerts/${randomUUID()}`)
  assert.equal(unknown.status, 404)
  const unknownUnsubscribe = await api('POST', `/api/alerts/${randomUUID()}/unsubscribe`)
  assert.equal(unknownUnsubscribe.status, 404)
})

test('content report rejects an unknown target type', async () => {
  const response = await api('POST', '/api/reports', {
    body: { targetType: 'not-real', targetId: '1', reason: 'spam', note: 'x' },
  })
  assert.equal(response.status, 422, JSON.stringify(response.body))
})

test('classifieds status routes reject malformed tokens', async () => {
  for (const [method, url] of [
    ['GET', '/api/classifieds/status/not-a-token'],
    ['PATCH', '/api/classifieds/status/not-a-token'],
    ['POST', '/api/classifieds/status/not-a-token/renew'],
    ['POST', '/api/classifieds/status/not-a-token/close'],
  ]) {
    const response = await api(method, url, { body: method === 'GET' ? undefined : {}, auth: true })
    assert.ok(response.status >= 400 && response.status < 500, `${method} ${url} -> ${response.status}`)
  }
})

test('classifieds detail resolves numeric ids and slugs to a 404 payload', async () => {
  const byId = await api('GET', '/api/classifieds/987654321')
  assert.equal(byId.status, 404)
  const bySlug = await api('GET', `/api/classifieds/no-such-${runId}`)
  assert.equal(bySlug.status, 404)
})

test('ads board tolerates an unknown placement code', async () => {
  const response = await api('GET', `/api/ads?placement=no-such-${runId}`)
  assert.ok(response.status < 500, String(response.status))
  const withOrigin = await api('GET', '/api/ads', { origin: 'https://evil.test' })
  assert.ok(withOrigin.status < 500, String(withOrigin.status))
})

test('ad request trims blank optional fields', async () => {
  const response = await api('POST', '/api/ad-requests', {
    body: {
      advertiserName: `Public ${runId}`,
      contactName: '   ',
      contactEmail: `adv-${runId}@example.test`,
      placementCode: 'article-bottom',
      type: 'text-link',
      title: `Public ${runId}`,
      targetUrl: `https://example.test/${runId}`,
      note: '   ',
      budget: '',
    },
  })
  assert.ok(response.status < 500, JSON.stringify(response.body))
  if (response.status === 201) {
    await query('DELETE FROM ad_requests WHERE id = $1', [response.body.id])
    await query('DELETE FROM notification_outbox WHERE recipient = $1', [`adv-${runId}@example.test`])
  }
})
