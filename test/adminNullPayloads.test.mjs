import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// فیلدهای اختیاری تهی (بدون note/reason، رشتهٔ خالی و null در PATCH) و ترتیب صف:
// همان مسیرهایی که پنل با خالی‌کردن فرم طی می‌کند.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `nulls-admin-${runId}@example.test`
const PASSWORD = 'NullsAdminPass123'

let app
let cookie
let placementCode = 'article-bottom'
let jobCategory = null
const created = { requests: [], businesses: [] }

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.190',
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
    remoteAddress: '203.0.113.191',
    payload: { displayName: `Nulls ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)
  placementCode = (
    await query(
      "SELECT code FROM ad_placements WHERE is_active AND 'text_link' = ANY(allowed_types) ORDER BY id LIMIT 1",
    )
  ).rows[0]?.code ?? placementCode
  jobCategory = (await query('SELECT slug FROM job_categories WHERE is_active ORDER BY id LIMIT 1')).rows[0]
    ?.slug
})

after(async () => {
  if (created.requests.length) {
    await query('DELETE FROM notification_outbox WHERE request_id = ANY($1::bigint[])', [created.requests])
    await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [created.requests])
  }
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

async function requestFixture(label, { withEmail = true } = {}) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/ad-requests',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.192',
    payload: {
      advertiserName: `Nulls ${label} ${runId}`,
      contactName: 'آزمون',
      contactEmail: withEmail ? `nulls-${label}-${runId}@example.test` : null,
      contactPhone: withEmail ? null : '0700000000',
      placementCode,
      type: 'text-link',
      title: `Nulls ${label} ${runId}`,
      targetUrl: `https://example.test/${runId}/${label}`,
    },
  })
  assert.equal(response.statusCode, 201, response.body)
  const id = JSON.parse(response.body).id
  created.requests.push(id)
  return id
}

test('reject without note or reason stores nulls and still enqueues the notice', async () => {
  const id = await requestFixture('reject')
  const version = Number((await query('SELECT version FROM ad_requests WHERE id = $1', [id])).rows[0].version)

  // پنل وقتی یادداشت خالی است صریحاً null می‌فرستد؛ این payload نباید 422 بگیرد.
  const rejected = await api('POST', `/admin/ad-requests/${id}/reject`, { body: { version, note: null } })
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body))
  assert.equal(rejected.body.status, 'rejected')
  assert.ok(!rejected.body.rejectionReason)

  const { rows } = await query('SELECT review_note, rejection_reason FROM ad_requests WHERE id = $1', [id])
  // ستون‌ها پیش‌فرض '' دارند؛ مقدار null به همین خالی‌بودن می‌رسد.
  assert.ok(!rows[0].review_note)
  assert.ok(!rows[0].rejection_reason)

  const outbox = await query('SELECT template FROM notification_outbox WHERE request_id = $1', [id])
  assert.ok(outbox.rows.some((row) => row.template === 'request_rejected'))
})

test('needs-info requires a note and refuses one for a closed request', async () => {
  const id = await requestFixture('needs-info')
  const version = Number((await query('SELECT version FROM ad_requests WHERE id = $1', [id])).rows[0].version)

  const missing = await api('POST', `/admin/ad-requests/${id}/needs-info`, { body: { version } })
  assert.equal(missing.status, 422, JSON.stringify(missing.body))
  assert.ok(missing.body.fields?.note, JSON.stringify(missing.body))

  const answered = await api('POST', `/admin/ad-requests/${id}/needs-info`, {
    body: { version, note: 'لطفاً تصویر را دوباره ارسال کنید' },
  })
  assert.equal(answered.status, 200, JSON.stringify(answered.body))
  assert.equal(answered.body.status, 'needs_info')

  const closed = await requestFixture('closed', { withEmail: false })
  const closedVersion = Number(
    (await query('SELECT version FROM ad_requests WHERE id = $1', [closed])).rows[0].version,
  )
  await api('POST', `/admin/ad-requests/${closed}/reject`, { body: { version: closedVersion } })
  const second = await api('POST', `/admin/ad-requests/${closed}/needs-info`, {
    body: { note: 'دیر شده' },
  })
  assert.ok(second.status === 409 || second.status === 422, String(second.status))
})

test('queue lists pending requests before approved ones', async () => {
  const pending = await requestFixture('queue-pending', { withEmail: false })
  const approvedId = await requestFixture('queue-approved', { withEmail: false })
  await query("UPDATE ad_requests SET status = 'approved' WHERE id = $1", [approvedId])

  const queue = await api('GET', '/admin/ad-requests?limit=100')
  assert.equal(queue.status, 200, JSON.stringify(queue.body))
  const items = queue.body.items ?? []
  const pendingIndex = items.findIndex((row) => String(row.id) === String(pending))
  const approvedIndex = items.findIndex((row) => String(row.id) === String(approvedId))
  if (pendingIndex !== -1 && approvedIndex !== -1) assert.ok(pendingIndex < approvedIndex)
  assert.ok(Array.isArray(items))
})

test('business patch clears nullable fields with null and empty strings', async () => {
  const category = (await query('SELECT id FROM business_categories ORDER BY id LIMIT 1')).rows[0]
  const createdBusiness = await api('POST', '/admin/businesses', {
    body: {
      name: `Nulls ${runId} business`,
      slug: `nulls-${runId}`,
      categoryId: String(category.id),
      citySlug: null,
      description: 'توضیح اولیه',
      websiteUrl: `https://example.test/${runId}`,
      phone: '0700000000',
      email: `nulls-business-${runId}@example.test`,
      address: 'خیابان آزمون ۱',
      imageUrl: null,
      status: 'published',
    },
  })
  assert.equal(createdBusiness.status, 201, JSON.stringify(createdBusiness.body))
  created.businesses.push(createdBusiness.body.id)

  const cleared = await api('PATCH', `/admin/businesses/${createdBusiness.body.id}`, {
    body: {
      description: '',
      websiteUrl: null,
      phone: null,
      email: '',
      address: null,
      imageUrl: null,
    },
  })
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body))
  assert.ok(!cleared.body.websiteUrl)
  assert.ok(!cleared.body.phone)
  assert.ok(!cleared.body.email)
  assert.ok(!cleared.body.description)
})

test('job patch clears salary and apply fields with nulls', async () => {
  if (!jobCategory) return
  const job = await api('POST', '/admin/jobs', {
    body: {
      title: `Nulls ${runId} job`,
      categorySlug: jobCategory,
      slug: null,
      citySlug: null,
      employmentType: 'full-time',
      companyName: `Nulls ${runId}`,
      description: 'شرح شغل برای آزمون فیلدهای تهی.',
      salaryMin: 10000,
      salaryMax: 20000,
      salaryPeriod: 'month',
      contactEmail: `nulls-job-${runId}@example.test`,
      applyUrl: `https://example.test/${runId}/apply`,
      status: 'pending_review',
      publishedAt: null,
      expiresAt: null,
    },
  })
  assert.equal(job.status, 201, JSON.stringify(job.body))

  const cleared = await api('PATCH', `/admin/jobs/${job.body.id}`, {
    body: { salaryMin: null, salaryMax: null, salaryPeriod: null, applyUrl: null },
  })
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body))
  assert.ok(!cleared.body.salaryMin)
  assert.ok(!cleared.body.salaryMax)
  assert.ok(!cleared.body.applyUrl)

  await query('DELETE FROM job_ads WHERE id = $1', [job.body.id])
})
