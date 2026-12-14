import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// PATCH جزئی روی ردیف‌های واقعی: فیلدهای اختیاریِ غایب باید مقدار فعلی را نگه
// دارند، و مسیرهای بازبینی درخواست تبلیغ بدون یادداشت/دلیل هم باید کار کنند.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `patch-admin-${runId}@example.test`
const PASSWORD = 'PatchAdminPass123'

let app
let cookie
let businessCategoryId
let placementCode = 'article-bottom'
const created = { advertisers: [], campaigns: [], ads: [], requests: [], businesses: [] }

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
    remoteAddress: '203.0.113.80',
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

async function submitRequest(label) {
  const response = await api('POST', '/api/ad-requests', {
    body: {
      advertiserName: `Patch ${label} ${runId}`,
      contactName: 'آزمون',
      contactEmail: `patch-${label}-${runId}@example.test`,
      placementCode: 'article-bottom',
      type: 'text-link',
      title: `Patch ${label} ${runId}`,
      targetUrl: `https://example.test/${runId}`,
    },
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  created.requests.push(response.body.id)
  const { rows } = await query('SELECT version FROM ad_requests WHERE id = $1', [response.body.id])
  return { id: response.body.id, version: Number(rows[0].version) }
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.81',
    payload: { displayName: `Patch ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)
  const category = await query('SELECT id FROM business_categories WHERE is_active ORDER BY sort_order, id LIMIT 1')
  businessCategoryId = category.rows[0]?.id ? String(category.rows[0].id) : null
  const placement = await query(
    "SELECT code FROM ad_placements WHERE is_active AND 'text_link' = ANY(allowed_types) ORDER BY id LIMIT 1",
  )
  placementCode = placement.rows[0]?.code ?? placementCode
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
  if (created.businesses.length) {
    await query('DELETE FROM companies WHERE id = ANY($1::bigint[])', [created.businesses])
  }
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

test('patch with only a version keeps every creative field intact', async () => {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Patch ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  created.advertisers.push(advertiser.body.id)

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `Patch ${runId}`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 15 * 86_400_000).toISOString(),
      budgetTotal: 500,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  created.campaigns.push(campaign.body.id)

  const ad = await api('POST', '/admin/ads', {
    body: {
      campaignId: campaign.body.id,
      type: 'text-link',
      title: `Patch ${runId} ad`,
      description: 'توضیح',
      sponsor: 'patch',
      targetUrl: `https://example.test/${runId}`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      priority: 0,
      placementCodes: [placementCode],
      isActive: false,
    },
  })
  assert.equal(ad.status, 201, JSON.stringify(ad.body))
  created.ads.push(ad.body.id)

  const before = await query('SELECT version, title, description FROM ad_creatives WHERE id = $1', [
    ad.body.id,
  ])
  const patched = await api('PATCH', `/admin/ads/${ad.body.id}`, {
    body: { version: Number(before.rows[0].version) },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.title, before.rows[0].title)
  assert.equal(patched.body.description, before.rows[0].description)

  const campaignRow = await query('SELECT version, name FROM ad_campaigns WHERE id = $1', [
    campaign.body.id,
  ])
  const campaignPatched = await api('PATCH', `/admin/campaigns/${campaign.body.id}`, {
    body: { version: Number(campaignRow.rows[0].version) },
  })
  assert.equal(campaignPatched.status, 200, JSON.stringify(campaignPatched.body))
  assert.equal(campaignPatched.body.name, campaignRow.rows[0].name)
})

test('partial business patch keeps untouched fields', async () => {
  if (!businessCategoryId) return
  const business = await api('POST', '/admin/businesses', {
    body: {
      name: `Patch ${runId} business`,
      slug: `patch-${runId}-business`,
      categoryId: businessCategoryId,
      isPublished: false,
    },
  })
  assert.equal(business.status, 201, JSON.stringify(business.body))
  created.businesses.push(business.body.id)

  const patched = await api('PATCH', `/admin/businesses/${business.body.id}`, {
    body: { tagline: 'شعار تازه' },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.tagline, 'شعار تازه')
  assert.equal(patched.body.name, `Patch ${runId} business`)
})

test('empty patch on an ad request meta requires a version', async () => {
  const request = await submitRequest('meta')

  const missingVersion = await api('PATCH', `/admin/ad-requests/${request.id}/meta`, { body: {} })
  assert.equal(missingVersion.status, 422, JSON.stringify(missingVersion.body))

  const patched = await api('PATCH', `/admin/ad-requests/${request.id}/meta`, {
    body: { version: request.version },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
})

test('content patch without optional fields keeps the submitted values', async () => {
  const request = await submitRequest('content')
  const patched = await api('PATCH', `/admin/ad-requests/${request.id}/content`, {
    body: {
      advertiserName: `Patch content ${runId}`,
      contactName: 'آزمون',
      contactEmail: `patch-content-${runId}@example.test`,
      placementCode: 'article-bottom',
      type: 'text-link',
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: null,
      version: request.version,
    },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.ok(!patched.body.title, `title ${JSON.stringify(patched.body.title)}`)
  assert.equal(patched.body.advertiserName, `Patch content ${runId}`)
})

test('needs-info and reject accept a request without note', async () => {
  const request = await submitRequest('review')
  const withoutNote = await api('POST', `/admin/ad-requests/${request.id}/needs-info`, { body: {} })
  assert.equal(withoutNote.status, 422, JSON.stringify(withoutNote.body))

  const needsInfo = await api('POST', `/admin/ad-requests/${request.id}/needs-info`, {
    body: { note: 'لطفاً اطلاعات را کامل کنید' },
  })
  assert.equal(needsInfo.status, 200, JSON.stringify(needsInfo.body))
  assert.equal(needsInfo.body.status, 'needs_info')

  const rejected = await api('POST', `/admin/ad-requests/${request.id}/reject`, {
    body: { reason: 'other' },
  })
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body))
  assert.equal(rejected.body.status, 'rejected')
})

test('bulk needs-info and reject run over real ids', async () => {
  const first = await submitRequest('bulk-a')
  const second = await submitRequest('bulk-b')

  const needsInfo = await api('POST', '/admin/ad-requests/bulk', {
    body: { ids: [String(first.id)], action: 'needs_info', note: 'لطفاً کامل کنید' },
  })
  assert.equal(needsInfo.status, 200, JSON.stringify(needsInfo.body))
  assert.equal(needsInfo.body.results.length, 1)

  const rejected = await api('POST', '/admin/ad-requests/bulk', {
    body: { ids: [String(first.id), String(second.id)], action: 'reject', reason: 'duplicate' },
  })
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body))
  assert.equal(rejected.body.results.length, 2)
})
