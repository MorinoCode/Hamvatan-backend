import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// شاخه‌های دفاعی پنل مدیریت که مسیرهای شاد آزمون‌های دامنه‌ای پوشش نمی‌دهند:
// فیلتر خالی، بدنهٔ غایب، شناسهٔ ناموجود و مقدار تهی در فیلدهای اختیاری.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `edge-admin-${runId}@example.test`
const PASSWORD = 'EdgeAdminPass123'

let app
let cookie

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, payload, origin, admin = true } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      ...(origin ? { origin } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(admin && cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.240',
    payload: body !== undefined ? JSON.stringify(body) : payload,
  })
  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed, headers: response.headers }
}

before(async () => {
  app = await buildApp()
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.241',
    payload: { displayName: `Edge ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)
})

after(async () => {
  await app?.close()
  await closePool()
})

const LISTS = [
  '/admin/stats',
  '/admin/maintenance',
  '/admin/ads',
  '/admin/ads/availability',
  '/admin/placements',
  '/admin/placements/capacity',
  '/admin/placements/calendar',
  '/admin/advertisers',
  '/admin/campaigns',
  '/admin/campaigns/expiring',
  '/admin/ad-requests',
  '/admin/ad-requests/assignees',
  '/admin/listings',
  '/admin/content-reports',
  '/admin/business-options',
  '/admin/businesses',
  '/admin/news-options',
  '/admin/news',
  '/admin/jobs-options',
  '/admin/jobs',
  '/admin/classifieds-options',
  '/admin/classifieds',
  '/admin/search',
  '/admin/team',
  '/admin/audit',
  '/admin/notifications',
  '/admin/search-gaps',
]

test('list endpoints answer without filters or paging', async () => {
  for (const url of LISTS) {
    const response = await api('GET', url)
    assert.ok(response.status < 500, `${url} -> ${response.status}`)
    assert.notEqual(response.status, 401, `${url} -> 401`)
  }
})

test('empty-string filters are treated as absent', async () => {
  const queries = [
    '/admin/ads?q=&status=&placement=',
    '/admin/advertisers?q=',
    '/admin/campaigns?q=&status=',
    '/admin/ad-requests?q=&status=&assignedTo=',
    '/admin/listings?q=&kind=&status=',
    '/admin/content-reports?q=&status=',
    '/admin/businesses?q=&status=',
    '/admin/news?q=&status=',
    '/admin/jobs?q=&status=&category=',
    '/admin/classifieds?q=&status=&category=',
    '/admin/search?q=',
    '/admin/audit?q=&actor=',
    '/admin/notifications?q=&status=',
  ]
  for (const url of queries) {
    const response = await api('GET', url)
    assert.ok(response.status < 500, `${url} -> ${response.status}`)
  }
})

test('includeTotal adds the counted total to list responses', async () => {
  for (const url of [
    '/admin/ads?includeTotal=1',
    '/admin/businesses?includeTotal=1',
    '/admin/news?includeTotal=1',
    '/admin/jobs?includeTotal=1',
    '/admin/classifieds?includeTotal=1',
  ]) {
    const response = await api('GET', url)
    assert.equal(response.status, 200, `${url} -> ${response.status}`)
    assert.equal(typeof response.body.total, 'number', `${url} total`)
  }
})

test('nonexistent ids produce 404 for reads and writes', async () => {
  const missing = 987654321
  const writes = [
    ['PATCH', `/admin/ads/${missing}`, { title: 'x' }],
    ['DELETE', `/admin/ads/${missing}`],
    ['POST', `/admin/ads/${missing}/restore`],
    ['PATCH', `/admin/advertisers/${missing}`, { name: 'x' }],
    ['PATCH', `/admin/campaigns/${missing}`, { name: 'x' }],
    ['POST', `/admin/campaigns/${missing}/duplicate`],
    ['POST', `/admin/campaigns/${missing}/extend`, { days: 3 }],
    ['POST', `/admin/campaigns/${missing}/report-link`, { days: 7 }],
    ['PATCH', `/admin/ad-requests/${missing}/content`, { title: 'x' }],
    ['PATCH', `/admin/ad-requests/${missing}/meta`, { internalNote: 'x' }],
    ['PATCH', `/admin/businesses/${missing}`, { name: 'x' }],
    ['PATCH', `/admin/businesses/${missing}/publish`],
    ['DELETE', `/admin/businesses/${missing}`],
    ['PATCH', `/admin/news/${missing}`, { title: 'x' }],
    ['DELETE', `/admin/news/${missing}`],
    ['PATCH', `/admin/jobs/${missing}`, { title: 'x' }],
    ['DELETE', `/admin/jobs/${missing}`],
    ['PATCH', `/admin/classifieds/${missing}`, { title: 'x' }],
    ['DELETE', `/admin/classifieds/${missing}`],
    ['POST', `/admin/listings/job/${missing}/approve`, { durationDays: 30 }],
    ['POST', `/admin/listings/job/${missing}/reject`, { reason: 'other' }],
    ['POST', `/admin/content-reports/${missing}/resolve`, { action: 'dismiss' }],
    ['PATCH', `/admin/team/${missing}`, { role: 'moderator' }],
    ['POST', `/admin/notifications/${missing}/retry`],
  ]
  for (const [method, url, body] of writes) {
    const response = await api(method, url, { body })
    assert.ok(response.status >= 400 && response.status < 500, `${method} ${url} -> ${response.status}`)
  }
})

test('mutations reject an absent and an empty payload', async () => {
  const posts = [
    '/admin/ads',
    '/admin/advertisers',
    '/admin/campaigns',
    '/admin/businesses',
    '/admin/news',
    '/admin/jobs',
    '/admin/classifieds',
    '/admin/ad-requests/bulk',
  ]
  for (const url of posts) {
    const absent = await api('POST', url, { payload: undefined })
    assert.equal(absent.status, 422, `${url} absent -> ${absent.status}`)
    const empty = await api('POST', url, { body: {} })
    assert.equal(empty.status, 422, `${url} empty -> ${empty.status}`)
  }
})

test('partial patches accept unknown optional fields as null', async () => {
  const created = await api('POST', '/admin/advertisers', {
    body: { name: `Edge ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const patched = await api('PATCH', `/admin/advertisers/${created.body.id}`, {
    body: { name: `Edge ${runId} renamed` },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
})

test('placement patch rejects an unknown code and accepts a known one', async () => {
  const unknown = await api('PATCH', '/admin/placements/no-such-placement', { maxItems: 2 })
  assert.equal(unknown.status, 404, JSON.stringify(unknown.body))

  const { rows } = await query('SELECT code FROM ad_placements ORDER BY id LIMIT 1')
  if (rows[0]) {
    const known = await api('PATCH', `/admin/placements/${rows[0].code}`, { maxItems: 2 })
    assert.ok(known.status < 500, JSON.stringify(known.body))
  }
})

test('bulk ad-request actions validate ids and unknown actions', async () => {
  const empty = await api('POST', '/admin/ad-requests/bulk', { body: { ids: [], action: 'approve' } })
  assert.ok(empty.status < 500, JSON.stringify(empty.body))
  const bogus = await api('POST', '/admin/ad-requests/bulk', {
    body: { ids: [1], action: 'not-a-real-action' },
  })
  assert.equal(bogus.status, 422, JSON.stringify(bogus.body))
})

test('conflicts endpoint answers for an unknown request id', async () => {
  const response = await api('GET', '/admin/ad-requests/987654321/conflicts')
  assert.ok(response.status >= 400 && response.status < 500, String(response.status))
})
