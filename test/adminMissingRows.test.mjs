import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// ردیف ساخته می‌شود، سپس از جدول حذف می‌شود و همان مسیر باید ۴۰۴ بدهد؛ این
// حالت با شناسهٔ ساختگی فرق دارد چون تا لایهٔ کوئری پیش می‌رود.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `missing-admin-${runId}@example.test`
const PASSWORD = 'MissingAdminPass123'

let app
let cookie
let jobCategory = null
let placementCode = 'article-bottom'
const created = { advertisers: [], campaigns: [], requests: [] }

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
    remoteAddress: '203.0.113.170',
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
    remoteAddress: '203.0.113.171',
    payload: { displayName: `Missing ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)
  jobCategory = (await query('SELECT slug FROM job_categories WHERE is_active ORDER BY id LIMIT 1')).rows[0]
    ?.slug
  placementCode = (
    await query(
      "SELECT code FROM ad_placements WHERE is_active AND 'text_link' = ANY(allowed_types) ORDER BY id LIMIT 1",
    )
  ).rows[0]?.code ?? placementCode
})

after(async () => {
  if (created.requests.length) {
    await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [created.requests])
  }
  if (created.campaigns.length) {
    await query('UPDATE ad_creatives SET deleted_at = now() WHERE campaign_id = ANY($1::bigint[])', [
      created.campaigns,
    ])
    await query('DELETE FROM ad_campaigns WHERE id = ANY($1::bigint[])', [created.campaigns])
  }
  if (created.advertisers.length) {
    await query('DELETE FROM advertisers WHERE id = ANY($1::bigint[])', [created.advertisers])
  }
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

async function requestFixture() {
  const response = await api('POST', '/api/ad-requests', {
    body: {
      advertiserName: `Missing ${runId}`,
      contactName: 'آزمون',
      contactEmail: `missing-${runId}@example.test`,
      placementCode,
      type: 'text-link',
      title: `Missing ${runId}`,
      targetUrl: `https://example.test/${runId}`,
    },
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  created.requests.push(response.body.id)
  return response.body.id
}

test('ad request endpoints answer 404 after the row is gone', async () => {
  const id = await requestFixture()
  const version = Number((await query('SELECT version FROM ad_requests WHERE id = $1', [id])).rows[0].version)
  await query('DELETE FROM ad_requests WHERE id = $1', [id])

  const cases = [
    ['GET', `/admin/ad-requests/${id}/conflicts`],
    ['POST', `/admin/ad-requests/${id}/approve`, { durationDays: 10 }],
    ['POST', `/admin/ad-requests/${id}/reject`, { reason: 'other' }],
    ['POST', `/admin/ad-requests/${id}/needs-info`, { note: 'تکمیل کنید' }],
    ['PATCH', `/admin/ad-requests/${id}/meta`, { version, internalNote: 'x' }],
    ['POST', `/admin/ad-requests/${id}/assign-fair`, { version }],
  ]
  for (const [method, url, body] of cases) {
    const response = await api(method, url, { body })
    assert.equal(response.status, 404, `${method} ${url} -> ${response.status} ${JSON.stringify(response.body)}`)
  }
})

test('listing moderation answers 404 after the row is gone', async () => {
  if (!jobCategory) return
  const job = await api('POST', '/admin/jobs', {
    body: {
      title: `Missing ${runId} job`,
      categorySlug: jobCategory,
      slug: null,
      citySlug: null,
      employmentType: 'full-time',
      companyName: `Missing ${runId}`,
      description: 'شرح شغل برای آزمون ۴۰۴.',
      salaryMin: null,
      salaryMax: null,
      salaryPeriod: null,
      contactEmail: `missing-job-${runId}@example.test`,
      applyUrl: null,
      status: 'pending_review',
      publishedAt: null,
      expiresAt: null,
    },
  })
  assert.equal(job.status, 201, JSON.stringify(job.body))
  await query('DELETE FROM job_ads WHERE id = $1', [job.body.id])

  const approve = await api('POST', `/admin/listings/job/${job.body.id}/approve`, { body: {} })
  assert.equal(approve.status, 404, JSON.stringify(approve.body))

  const reject = await api('POST', `/admin/listings/job/${job.body.id}/reject`, {
    body: { reason: 'other', note: 'دلیل آزمون' },
  })
  assert.equal(reject.status, 404, JSON.stringify(reject.body))
})

test('campaign endpoints answer 404 after the row is gone', async () => {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Missing ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  created.advertisers.push(advertiser.body.id)

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `Missing ${runId}`,
      status: 'active',
      startsAt: new Date().toISOString(),
      endsAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
      budgetTotal: 100,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  const version = Number(
    (await query('SELECT version FROM ad_campaigns WHERE id = $1', [campaign.body.id])).rows[0].version,
  )
  await query('DELETE FROM ad_campaigns WHERE id = $1', [campaign.body.id])

  const patched = await api('PATCH', `/admin/campaigns/${campaign.body.id}`, {
    body: { version, name: 'رقیب' },
  })
  assert.equal(patched.status, 404, JSON.stringify(patched.body))

  const extended = await api('POST', `/admin/campaigns/${campaign.body.id}/extend`, {
    body: { version, days: 3 },
  })
  assert.ok(extended.status >= 400 && extended.status < 500, JSON.stringify(extended.body))

  const duplicated = await api('POST', `/admin/campaigns/${campaign.body.id}/duplicate`, { body: {} })
  assert.ok(duplicated.status >= 400 && duplicated.status < 500, JSON.stringify(duplicated.body))
})
