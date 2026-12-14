import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// ورودی‌های مرزی اسکیماهای پنل: ایمیل خالی/تهی، بودجهٔ متنی، ابعاد رشته‌ای و
// قاعدهٔ «تلفن یا ایمیل» در ویرایش محتوای درخواست.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `transform-admin-${runId}@example.test`
const PASSWORD = 'TransformAdminPass123'

let app
let cookie
let placementCode = 'article-bottom'
const created = { advertisers: [], campaigns: [], requests: [], ads: [] }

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
    remoteAddress: '203.0.113.200',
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
    remoteAddress: '203.0.113.201',
    payload: { displayName: `Transform ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)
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

test('advertiser contact email accepts empty string, null and a valid address', async () => {
  const blank = await api('POST', '/admin/advertisers', {
    body: { name: `Transform ${runId} blank`, contactEmail: '', websiteUrl: '' },
  })
  assert.equal(blank.status, 201, JSON.stringify(blank.body))
  created.advertisers.push(blank.body.id)
  assert.ok(!blank.body.contactEmail)
  assert.ok(!blank.body.websiteUrl)

  const nulled = await api('POST', '/admin/advertisers', {
    body: { name: `Transform ${runId} null`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(nulled.status, 201, JSON.stringify(nulled.body))
  created.advertisers.push(nulled.body.id)
  assert.ok(!nulled.body.contactEmail)

  const valid = await api('POST', '/admin/advertisers', {
    body: {
      name: `Transform ${runId} valid`,
      contactEmail: `Advert-${runId}@Example.TEST`,
      websiteUrl: null,
    },
  })
  assert.equal(valid.status, 201, JSON.stringify(valid.body))
  created.advertisers.push(valid.body.id)
  assert.equal(valid.body.contactEmail, `advert-${runId}@example.test`)

  const invalid = await api('POST', '/admin/advertisers', {
    body: { name: `Transform ${runId} invalid`, contactEmail: 'not-an-email', websiteUrl: null },
  })
  assert.equal(invalid.status, 422, JSON.stringify(invalid.body))
  assert.ok(invalid.body.fields?.contactEmail)
})

test('campaign budget accepts an empty string, a numeric string and null', async () => {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Transform ${runId} budget`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  created.advertisers.push(advertiser.body.id)

  const base = {
    advertiserId: advertiser.body.id,
    status: 'active',
    startsAt: new Date().toISOString(),
    endsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
  }

  const empty = await api('POST', '/admin/campaigns', {
    body: { ...base, name: `Transform ${runId} empty`, budgetTotal: '' },
  })
  assert.equal(empty.status, 201, JSON.stringify(empty.body))
  created.campaigns.push(empty.body.id)
  assert.ok(!empty.body.budgetTotal)

  const numeric = await api('POST', '/admin/campaigns', {
    body: { ...base, name: `Transform ${runId} numeric`, budgetTotal: '250' },
  })
  assert.equal(numeric.status, 201, JSON.stringify(numeric.body))
  created.campaigns.push(numeric.body.id)
  assert.equal(Number(numeric.body.budgetTotal), 250)

  const nulled = await api('POST', '/admin/campaigns', {
    body: { ...base, name: `Transform ${runId} null`, budgetTotal: null },
  })
  assert.equal(nulled.status, 201, JSON.stringify(nulled.body))
  created.campaigns.push(nulled.body.id)
  assert.ok(!nulled.body.budgetTotal)
})

test('creative dimensions accept numeric strings and an empty value', async () => {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Transform ${runId} dims`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  created.advertisers.push(advertiser.body.id)

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `Transform ${runId} dims`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      budgetTotal: 100,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  created.campaigns.push(campaign.body.id)

  const ad = await api('POST', '/admin/ads', {
    body: {
      campaignId: campaign.body.id,
      type: 'banner',
      title: `Transform ${runId} ad`,
      description: 'توضیح',
      imageUrl: `https://example.test/${runId}.png`,
      imageWidth: '1200',
      imageHeight: '400',
      targetUrl: `https://example.test/${runId}`,
      priority: 0,
      placementCodes: [placementCode],
      isActive: true,
      queue: true,
    },
  })
  assert.equal(ad.status, 201, JSON.stringify(ad.body))
  created.ads.push(ad.body.id)
  assert.equal(Number(ad.body.imageWidth), 1200)
  assert.equal(Number(ad.body.imageHeight), 400)
})

test('ad request content patch enforces the phone-or-email rule', async () => {
  const createdRequest = await app.inject({
    method: 'POST',
    url: '/api/ad-requests',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.202',
    payload: {
      advertiserName: `Transform ${runId} content`,
      contactName: 'آزمون',
      contactEmail: `transform-${runId}@example.test`,
      placementCode,
      type: 'text-link',
      title: `Transform ${runId} content`,
      targetUrl: `https://example.test/${runId}/content`,
    },
  })
  assert.equal(createdRequest.statusCode, 201, createdRequest.body)
  const id = JSON.parse(createdRequest.body).id
  created.requests.push(id)

  const detail = await query(
    'SELECT version, advertiser_name, contact_name, placement_code, title FROM ad_requests WHERE id = $1',
    [id],
  )
  const base = {
    advertiserName: detail.rows[0].advertiser_name,
    contactName: detail.rows[0].contact_name,
    placementCode: detail.rows[0].placement_code,
    type: 'text-link',
    title: detail.rows[0].title,
    sponsor: '',
    imageUrl: null,
    imageWidth: null,
    imageHeight: null,
    targetUrl: `https://example.test/${runId}/content`,
    ctaLabel: '',
    version: Number(detail.rows[0].version),
  }

  const both = await api('PATCH', `/admin/ad-requests/${id}/content`, {
    body: { ...base, contactEmail: null, contactPhone: null },
  })
  assert.equal(both.status, 422, JSON.stringify(both.body))
  assert.ok(both.body.fields?.contactPhone)

  const phoneOnly = await api('PATCH', `/admin/ad-requests/${id}/content`, {
    body: { ...base, contactEmail: '', contactPhone: '0700111222' },
  })
  assert.equal(phoneOnly.status, 200, JSON.stringify(phoneOnly.body))
  assert.equal(phoneOnly.body.contactPhone, '0700111222')
  assert.ok(!phoneOnly.body.contactEmail)
})
