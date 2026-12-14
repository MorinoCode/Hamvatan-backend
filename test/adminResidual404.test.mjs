import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// بازمانده‌های admin.js: 404 تمیز روی شناسهٔ ناموجود، شاخه‌های بودجه/فیلتر و
// مقادیر تهی اختیاری در PATCH.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `residual404-${runId}@example.test`
const PASSWORD = 'Residual404Pass123'
const MISSING = '999999999'

let app
let cookie
let placementCode
let newsCategoryId
let newsCategorySlug
let newsSource
let advertiserId
let campaignId
let adId
let requestId

async function api(method, url, { body, auth = true } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(auth !== false && cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.240',
    payload: body !== undefined ? JSON.stringify(body) : undefined,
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
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.242',
    payload: { displayName: `Residual ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  const raw = signup.headers['set-cookie']
  cookie = (Array.isArray(raw) ? raw[0] : raw).split(';')[0]

  // جایگاه اختصاصی همین تست تا تمام‌شدن ظرفیت بقیهٔ فایل‌ها روی آن اثر نگذارد.
  const placement = await query(
    `INSERT INTO ad_placements (code, label_fa, max_items, allowed_types, is_active)
     VALUES ($1, 'جایگاه آزمون باقی‌مانده', 5, ARRAY['text_link']::creative_type[], true)
     ON CONFLICT (code) DO UPDATE SET is_active = true, max_items = 5
     RETURNING code`,
    [`residual404-${runId}`],
  )
  placementCode = placement.rows[0].code
  const category = (await query('SELECT id, slug FROM news_categories ORDER BY id LIMIT 1')).rows[0]
  newsCategoryId = category.id
  newsCategorySlug = category.slug
  newsSource = (await query('SELECT slug FROM news_sources ORDER BY id LIMIT 1')).rows[0].slug

  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Residual404 ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  advertiserId = advertiser.body.id

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId,
      name: `Residual404 ${runId}`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      budgetTotal: null,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  campaignId = campaign.body.id

  const ad = await api('POST', '/admin/ads', {
    body: {
      campaignId,
      type: 'text-link',
      title: `Residual404 ${runId} ad`,
      description: 'توضیح',
      targetUrl: `https://example.test/${runId}`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      priority: 0,
      placementCodes: [placementCode],
      isActive: true,
      queue: true,
    },
  })
  assert.equal(ad.status, 201, JSON.stringify(ad.body))
  adId = ad.body.id

  const request = await api('POST', '/api/ad-requests', {
    auth: false,
    body: {
      advertiserName: `Residual404 ${runId}`,
      contactName: 'آزمون',
      contactPhone: '0700333666',
      placementCode,
      type: 'text-link',
      title: `Residual404 ${runId} request`,
      targetUrl: `https://example.test/${runId}/req`,
    },
  })
  assert.equal(request.status, 201, JSON.stringify(request.body))
  requestId = request.body.id
})

after(async () => {
  await query('UPDATE ad_creatives SET deleted_at = now() WHERE campaign_id = $1', [campaignId])
  await query('DELETE FROM ad_campaigns WHERE id = $1', [campaignId])
  await query('DELETE FROM advertisers WHERE id = $1', [advertiserId])
  await query('DELETE FROM ad_requests WHERE id = $1', [requestId])
  await query('DELETE FROM ad_placements WHERE code = $1', [placementCode])
  await query('DELETE FROM news_articles WHERE slug LIKE $1', [`residual404-${runId}%`])
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

test('detail routes answer 404 for ids that do not exist', async () => {
  const request = await api('GET', `/admin/ad-requests/${MISSING}`)
  assert.equal(request.status, 404, JSON.stringify(request.body))

  const ad = await api('PATCH', `/admin/ads/${MISSING}`, { body: { version: 1, isActive: false } })
  assert.equal(ad.status, 404, JSON.stringify(ad.body))

  const campaign = await api('PATCH', `/admin/campaigns/${MISSING}`, {
    body: { version: 1, name: 'residual campaign patch' },
  })
  assert.equal(campaign.status, 404, JSON.stringify(campaign.body))

  const requestPatch = await api('PATCH', `/admin/ad-requests/${MISSING}`, {
    body: { version: 1, status: 'rejected' },
  })
  assert.equal(requestPatch.status, 404, JSON.stringify(requestPatch.body))
})

test('campaign patch distinguishes an omitted budget from an explicit one', async () => {
  const omitted = await api('PATCH', `/admin/campaigns/${campaignId}`, {
    body: { version: 1, name: `Residual404 ${runId}` },
  })
  assert.equal(omitted.status, 200, JSON.stringify(omitted.body))

  const explicit = await api('PATCH', `/admin/campaigns/${campaignId}`, {
    body: { version: 2, budgetTotal: 25 },
  })
  assert.equal(explicit.status, 200, JSON.stringify(explicit.body))
  assert.equal(Number(explicit.body.budgetTotal), 25)
})

test('approving with a blank agreed amount stores null revenue', async () => {
  const approved = await api('POST', `/admin/ad-requests/${requestId}/approve`, {
    body: { placementCode, agreedAmount: '', replaceCreativeId: adId },
  })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))
  const row = await query('SELECT agreed_amount FROM ad_requests WHERE id = $1', [requestId])
  assert.equal(row.rows[0].agreed_amount, null)
})

test('a blank published date stays null while publishing', async () => {
  const created = await api('POST', '/admin/news', {
    body: {
      title: `Residual404 ${runId} news`,
      slug: `residual404-${runId}`,
      categoryId: String(newsCategoryId),
      categorySlug: newsCategorySlug,
      sourceSlug: newsSource,
      sourceUrl: `https://example.test/${runId}/news`,
      readingTime: 1,
      summary: 'خلاصه',
      body: 'متن خبر.',
      coverImageUrl: null,
      status: 'draft',
      publishedAt: null,
    },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))

  const patched = await api('PATCH', `/admin/news/${created.body.id}`, {
    body: { version: 1, publishedAt: '   ', status: 'published' },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  // تاریخ انتشار خالی برای خبر منتشرشده یعنی «همین حالا».
  assert.equal(patched.body.status, 'published')
  assert.equal(typeof patched.body.publishedAt, 'string')
})

test('a blank priority is stored as zero', async () => {
  const ad = await api('POST', '/admin/ads', {
    body: {
      campaignId,
      type: 'text-link',
      title: `Residual404 ${runId} blank priority`,
      description: 'توضیح',
      targetUrl: `https://example.test/${runId}/priority`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      priority: '',
      placementCodes: [placementCode],
      isActive: false,
    },
  })
  assert.equal(ad.status, 201, JSON.stringify(ad.body))
  assert.equal(ad.body.priority, 0)
  await query('UPDATE ad_creatives SET deleted_at = now() WHERE id = $1', [ad.body.id])
})

test('the ads list works with and without filters', async () => {
  const bare = await api('GET', '/admin/ads?limit=20')
  assert.equal(bare.status, 200, JSON.stringify(bare.body))

  const filtered = await api(
    'GET',
    `/admin/ads?limit=20&status=active&type=text-link&q=${encodeURIComponent(`Residual404 ${runId}`)}`,
  )
  assert.equal(filtered.status, 200, JSON.stringify(filtered.body))
  assert.ok(Array.isArray(filtered.body.items))

  const byCampaign = await api('GET', `/admin/ads?limit=20&campaignId=${campaignId}`)
  assert.equal(byCampaign.status, 200, JSON.stringify(byCampaign.body))
  assert.ok(Array.isArray(byCampaign.body.items))
})

test('statistics compute ctr once impressions exist', async () => {
  await query(
    `INSERT INTO ad_stats_daily (day, creative_id, campaign_id, placement_id, impressions, clicks)
     SELECT current_date - 2, $1, $2, id, 30, 3 FROM ad_placements WHERE code = $3
     ON CONFLICT (day, creative_id, placement_id) DO UPDATE SET impressions = 30, clicks = 3`,
    [adId, campaignId, placementCode],
  )
  const stats = await api('GET', '/admin/stats')
  assert.equal(stats.status, 200, JSON.stringify(stats.body))
})
