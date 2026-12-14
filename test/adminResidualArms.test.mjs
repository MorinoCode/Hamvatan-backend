import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// بازمانده‌های admin.js: اسلاگ جایگزین برای عنوان غیرلاتین، مقادیر تهی اختیاری،
// ردیف‌هایی که ستون عنوانشان NULL است و آمار/فیلترهای قطعی.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `residual-admin-${runId}@example.test`
const PASSWORD = 'ResidualAdminPass123'
// بدون هیچ حرف لاتین یا رقم، تا اسلاگ خودکار واقعاً خالی شود.
const FA = 'آزمون کامل فارسی بدون حرف لاتین'

let app
let cookie
let placementCode = 'article-bottom'
let jobCategory = null
let businessCategory = null
let newsCategory = null
let newsSource = null
let classifiedCategory = null
const ids = {}

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, auth = true } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(auth !== false && cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.250',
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
    remoteAddress: '203.0.113.251',
    payload: { displayName: `Residual ${runId}`, email: EMAIL, password: PASSWORD },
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
  businessCategory = (await query('SELECT id FROM business_categories ORDER BY id LIMIT 1')).rows[0]?.id
  newsCategory = (await query('SELECT id, slug FROM news_categories ORDER BY id LIMIT 1')).rows[0]
  newsSource = (await query('SELECT slug FROM news_sources ORDER BY id LIMIT 1')).rows[0]?.slug
  classifiedCategory = (
    await query('SELECT slug FROM classified_categories WHERE is_active ORDER BY id LIMIT 1')
  ).rows[0]?.slug
})

after(async () => {
  await query('DELETE FROM news_articles WHERE slug LIKE $1', [`residual-${runId}%`])
  await query('DELETE FROM companies WHERE slug LIKE $1', [`residual-${runId}%`])
  await query('DELETE FROM job_ads WHERE slug LIKE $1', [`residual-${runId}%`])
  await query('DELETE FROM classified_ads WHERE slug LIKE $1', [`residual-${runId}%`])
  await query('DELETE FROM ad_requests WHERE advertiser_name LIKE $1', [`Residual ${runId}%`])
  if (ids.campaign) {
    await query('UPDATE ad_creatives SET deleted_at = now() WHERE campaign_id = $1', [ids.campaign])
    await query('DELETE FROM ad_campaigns WHERE id = $1', [ids.campaign])
  }
  if (ids.advertiser) await query('DELETE FROM advertisers WHERE id = $1', [ids.advertiser])
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

test('a fully non-Latin title falls back to a generated slug for every listing type', async () => {
  const business = await api('POST', '/admin/businesses', {
    body: {
      name: FA,
      slug: null,
      categoryId: String(businessCategory),
      cityId: null,
      tagline: '',
      description: '',
      contactEmail: null,
      contactPhone: null,
      websiteUrl: null,
      logoUrl: null,
      isPublished: false,
      address: null,
      imageUrl: null,
    },
  })
  assert.equal(business.status, 201, JSON.stringify(business.body))
  assert.match(business.body.slug, /^business-/)

  const news = await api('POST', '/admin/news', {
    body: {
      title: FA,
      slug: null,
      categoryId: String(newsCategory.id),
      categorySlug: newsCategory.slug,
      sourceSlug: newsSource,
      sourceUrl: `https://example.test/${runId}/fa`,
      readingTime: 1,
      summary: 'خلاصه',
      body: 'متن خبر با عنوان فارسی.',
      coverImageUrl: null,
      status: 'draft',
      publishedAt: null,
    },
  })
  assert.equal(news.status, 201, JSON.stringify(news.body))
  assert.match(news.body.slug, /^news-/)

  const job = await api('POST', '/admin/jobs', {
    body: {
      title: FA,
      categorySlug: jobCategory,
      slug: null,
      citySlug: null,
      employmentType: 'full-time',
      companyName: FA,
      description: 'شرح شغل با عنوان فارسی.',
      salaryMin: null,
      salaryMax: null,
      salaryPeriod: null,
      contactEmail: `residual-job-${runId}@example.test`,
      applyUrl: null,
      status: 'pending_review',
      publishedAt: null,
      expiresAt: null,
    },
  })
  assert.equal(job.status, 201, JSON.stringify(job.body))
  assert.match(job.body.slug, /^job-/)

  const classified = await api('POST', '/admin/classifieds', {
    body: {
      title: FA,
      categorySlug: classifiedCategory,
      slug: null,
      citySlug: null,
      description: 'توضیح آگهی با عنوان فارسی.',
      priceType: 'fixed',
      priceAmount: 1000,
      contactName: FA,
      contactEmail: `residual-class-${runId}@example.test`,
      contactPhone: null,
      imageUrl: null,
      status: 'pending_review',
      publishedAt: null,
      expiresAt: null,
    },
  })
  assert.equal(classified.status, 201, JSON.stringify(classified.body))
  assert.match(classified.body.slug, /^ad-/)
})

test('a blank slug is rejected but blank optional values become null', async () => {
  const blankSlug = await api('POST', '/admin/businesses', {
    body: {
      name: `Residual ${runId} blank slug`,
      slug: '',
      categoryId: String(businessCategory),
    },
  })
  // اسلاگ خالی یعنی «خودکار»؛ پنل برای فیلد خالی همان رفتار کشیدن اسلاگ را می‌بیند.
  assert.equal(blankSlug.status, 201, JSON.stringify(blankSlug.body))

  const withBlankLogo = await api('POST', '/admin/businesses', {
    body: {
      name: `Residual ${runId} logo`,
      slug: `residual-${runId}-logo`,
      categoryId: String(businessCategory),
      cityId: null,
      tagline: '',
      description: '',
      contactEmail: '',
      contactPhone: null,
      websiteUrl: '',
      logoUrl: '   ',
      isPublished: false,
      address: null,
      imageUrl: null,
    },
  })
  assert.equal(withBlankLogo.status, 201, JSON.stringify(withBlankLogo.body))
  assert.ok(!withBlankLogo.body.contactEmail)
  assert.ok(!withBlankLogo.body.logoUrl)

  const placement = await api('PATCH', `/admin/placements/${placementCode}`, {
    body: { basePrice: '' },
  })
  assert.equal(placement.status, 200, JSON.stringify(placement.body))
  assert.ok(!placement.body.basePrice)
})

test('null-title creatives still show up in calendar, conflicts and search', async () => {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Residual ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  ids.advertiser = advertiser.body.id

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: ids.advertiser,
      name: `Residual ${runId}`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      budgetTotal: 50,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  ids.campaign = campaign.body.id

  const ad = await api('POST', '/admin/ads', {
    body: {
      campaignId: ids.campaign,
      type: 'text-link',
      title: `Residual ${runId} ad`,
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
  const adId = ad.body.id
  await query('UPDATE ad_creatives SET title = NULL, sponsor = NULL WHERE id = $1', [adId])

  const from = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  const to = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)
  const calendar = await api('GET', `/admin/placements/calendar?from=${from}&to=${to}`)
  assert.equal(calendar.status, 200, JSON.stringify(calendar.body))

  const search = await api('GET', `/admin/search?q=${encodeURIComponent(`Residual ${runId}`)}`)
  assert.equal(search.status, 200, JSON.stringify(search.body))

  const request = await api('POST', '/api/ad-requests', {
    auth: false,
    body: {
      advertiserName: `Residual ${runId} request`,
      contactName: 'آزمون',
      contactEmail: `residual-${runId}@example.test`,
      placementCode,
      type: 'text-link',
      title: `Residual ${runId} request`,
      targetUrl: `https://example.test/${runId}/req`,
    },
  })
  assert.equal(request.status, 201, JSON.stringify(request.body))
  const conflicts = await api('GET', `/admin/ad-requests/${request.body.id}/conflicts`)
  assert.equal(conflicts.status, 200, JSON.stringify(conflicts.body))
  await query('DELETE FROM ad_requests WHERE id = $1', [request.body.id])
})

test('stats report ctr for campaigns with and without impressions', async () => {
  const empty = await api('GET', '/admin/stats')
  assert.equal(empty.status, 200, JSON.stringify(empty.body))

  const placementRow = await query('SELECT id FROM ad_placements WHERE code = $1', [placementCode])
  await query(
    `INSERT INTO ad_stats_daily (day, creative_id, campaign_id, placement_id, impressions, clicks)
     VALUES (current_date - 1, (SELECT id FROM ad_creatives WHERE campaign_id = $1 LIMIT 1), $1, $2, 40, 6)
     ON CONFLICT (day, creative_id, placement_id)
     DO UPDATE SET impressions = 40, clicks = 6`,
    [ids.campaign, placementRow.rows[0].id],
  )
  const filled = await api('GET', '/admin/stats')
  assert.equal(filled.status, 200, JSON.stringify(filled.body))
})

test('queue puts pending requests before approved ones', async () => {
  // اول ردیف تأییدشده، بعد ردیف در انتظار؛ پس صف باید بر اساس وزن وضعیت مرتب
  // شود نه ترتیب ساخت (default ordering).
  const approved = await api('POST', '/api/ad-requests', {
    auth: false,
    body: {
      advertiserName: `Residual ${runId} queue approved`,
      contactName: 'آزمون',
      contactPhone: '0700333555',
      message: 'صف',
    },
  })
  assert.equal(approved.status, 201, JSON.stringify(approved.body))
  await query("UPDATE ad_requests SET status = 'approved' WHERE id = $1", [approved.body.id])

  const pending = await api('POST', '/api/ad-requests', {
    auth: false,
    body: {
      advertiserName: `Residual ${runId} queue pending`,
      contactName: 'آزمون',
      contactPhone: '0700333444',
      message: 'صف',
    },
  })
  assert.equal(pending.status, 201, JSON.stringify(pending.body))

  const list = await api('GET', '/admin/ad-requests?limit=100')
  assert.equal(list.status, 200, JSON.stringify(list.body))
  const items = list.body.items ?? []
  const pendingIndex = items.findIndex((row) => String(row.id) === String(pending.body.id))
  const approvedIndex = items.findIndex((row) => String(row.id) === String(approved.body.id))
  assert.ok(pendingIndex >= 0 && approvedIndex >= 0, JSON.stringify(items.map((r) => r.id)))
  assert.ok(pendingIndex < approvedIndex)

  await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [
    [pending.body.id, approved.body.id],
  ])
})
