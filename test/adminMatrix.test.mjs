import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// ماتریس payload پنل مدیریت: هر فیلد اختیاری یک بار «آمده» و یک بار «غایب»
// روی ردیف واقعی همان دامنه آزموده می‌شود؛ به‌علاوهٔ فیلترهای فهرست و
// مسیرهای خطای نسخه/نقش/شناسه.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `matrix-admin-${runId}@example.test`
const MOD_EMAIL = `matrix-mod-${runId}@example.test`
const PASSWORD = 'MatrixAdminPass123'

let app
let adminCookie
let modCookie
let adminId
const ids = {
  advertisers: [],
  campaigns: [],
  ads: [],
  businesses: [],
  news: [],
  jobs: [],
  classifieds: [],
  requests: [],
}
const slugs = { jobCategory: null, classifiedCategory: null, newsCategory: null, location: null }
let placementCode = 'article-bottom'
// جایگاهی که کارت هم‌شکل محتوا را نمی‌پذیرد؛ برای سنجش «قالب ناسازگار»
// لازم است، چون پایان خبر حالا خودش کارت را قبول می‌کند (migration 044).
let bannerOnlyPlacementCode = 'news-bottom'

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, cookie = adminCookie, origin = false } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      ...(origin ? { origin: ORIGIN } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.90',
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

async function signup(email, name, role) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.91',
    payload: { displayName: name, email, password: PASSWORD },
  })
  assert.equal(response.statusCode, 201, response.body)
  if (role) await query('UPDATE users SET role = $1 WHERE email = $2', [role, email])
  if (role === 'admin') {
    const { rows } = await query('SELECT id FROM users WHERE email = $1', [email])
    adminId = String(rows[0].id)
  }
  return cookieOf(response)
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  adminCookie = await signup(ADMIN_EMAIL, `Matrix ${runId}`, 'admin')
  modCookie = await signup(MOD_EMAIL, `Matrix mod ${runId}`, 'moderator')

  const jobCategory = await query('SELECT slug FROM job_categories WHERE is_active ORDER BY id LIMIT 1')
  slugs.jobCategory = jobCategory.rows[0]?.slug ?? null
  const classifiedCategory = await query(
    'SELECT slug FROM classified_categories WHERE is_active ORDER BY id LIMIT 1',
  )
  slugs.classifiedCategory = classifiedCategory.rows[0]?.slug ?? null
  const newsCategory = await query('SELECT slug FROM news_categories ORDER BY id LIMIT 1')
  slugs.newsCategory = newsCategory.rows[0]?.slug ?? null
  const location = await query('SELECT slug FROM locations WHERE is_active ORDER BY id LIMIT 1')
  slugs.location = location.rows[0]?.slug ?? null
  const placement = await query(
    "SELECT code FROM ad_placements WHERE is_active AND 'text_link' = ANY(allowed_types) ORDER BY id LIMIT 1",
  )
  placementCode = placement.rows[0]?.code ?? placementCode
  const bannerOnly = await query(
    `SELECT code FROM ad_placements
      WHERE is_active
        AND 'banner' = ANY(allowed_types)
        AND NOT ('sponsored_card' = ANY(allowed_types))
      ORDER BY id LIMIT 1`,
  )
  bannerOnlyPlacementCode = bannerOnly.rows[0]?.code ?? bannerOnlyPlacementCode
})

after(async () => {
  if (ids.classifieds.length) {
    await query('DELETE FROM classified_ads WHERE id = ANY($1::bigint[])', [ids.classifieds])
  }
  if (ids.jobs.length) await query('DELETE FROM job_ads WHERE id = ANY($1::bigint[])', [ids.jobs])
  if (ids.news.length) await query('DELETE FROM news_articles WHERE id = ANY($1::bigint[])', [ids.news])
  if (ids.requests.length) {
    await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [ids.requests])
  }
  if (ids.campaigns.length) {
    await query('UPDATE ad_creatives SET deleted_at = now() WHERE campaign_id = ANY($1::bigint[])', [
      ids.campaigns,
    ])
    await query('DELETE FROM ad_campaigns WHERE id = ANY($1::bigint[])', [ids.campaigns])
  }
  if (ids.advertisers.length) {
    await query('DELETE FROM advertisers WHERE id = ANY($1::bigint[])', [ids.advertisers])
  }
  if (ids.businesses.length) {
    await query('DELETE FROM companies WHERE id = ANY($1::bigint[])', [ids.businesses])
  }
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = ANY($1))', [
    [ADMIN_EMAIL, MOD_EMAIL],
  ])
  await query('DELETE FROM users WHERE email = ANY($1)', [[ADMIN_EMAIL, MOD_EMAIL]])
  await app?.close()
  await closePool()
})

async function adFixture() {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Matrix ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  ids.advertisers.push(advertiser.body.id)

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `Matrix ${runId}`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 20 * 86_400_000).toISOString(),
      budgetTotal: 1000,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  ids.campaigns.push(campaign.body.id)

  const ad = await api('POST', '/admin/ads', {
    body: {
      campaignId: campaign.body.id,
      type: 'text-link',
      title: `Matrix ${runId} ad`,
      description: 'توضیح',
      sponsor: 'matrix',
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
  ids.ads.push(ad.body.id)
  return { advertiser: advertiser.body, campaign: campaign.body, ad: ad.body }
}

test('creative patch accepts every optional field together', async () => {
  const { ad } = await adFixture()
  const { rows } = await query('SELECT version FROM ad_creatives WHERE id = $1', [ad.id])
  await query("UPDATE ad_placements SET allowed_types = ARRAY['banner']::creative_type[] WHERE code = $1", [
    bannerOnlyPlacementCode,
  ])
  try {
    const wrongFormat = await api('PATCH', `/admin/ads/${ad.id}`, {
      body: { version: Number(rows[0].version), type: 'sponsored-card', placementCodes: [bannerOnlyPlacementCode] },
    })
    assert.equal(wrongFormat.status, 422, JSON.stringify(wrongFormat.body))
  } finally {
    await query(
      "UPDATE ad_placements SET allowed_types = ARRAY['banner', 'sponsored_card', 'text_link']::creative_type[] WHERE code = $1",
      [bannerOnlyPlacementCode],
    )
  }

  const patched = await api('PATCH', `/admin/ads/${ad.id}`, {
    body: {
      version: Number(rows[0].version),
      type: 'text-link',
      title: `Matrix ${runId} ad v2`,
      description: 'توضیح تازه',
      sponsor: 'matrix2',
      imageUrl: null,
      imageWidth: 320,
      imageHeight: 240,
      targetUrl: `https://example.test/${runId}/v2`,
      ctaLabel: 'بیشتر',
      priority: 2,
      isActive: true,
      placementCodes: [placementCode],
    },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.title, `Matrix ${runId} ad v2`)
  assert.equal(patched.body.ctaLabel, 'بیشتر')
  assert.equal(patched.body.priority, 2)
})

test('creative patch rejects a stale version and a non-numeric id', async () => {
  const { ad } = await adFixture()
  const { rows } = await query('SELECT version FROM ad_creatives WHERE id = $1', [ad.id])
  const stale = await api('PATCH', `/admin/ads/${ad.id}`, {
    body: { version: Number(rows[0].version) + 5, title: 'stale' },
  })
  assert.ok(stale.status >= 400 && stale.status < 500, JSON.stringify(stale.body))

  const badId = await api('PATCH', '/admin/ads/not-a-number', { body: { version: 1 } })
  assert.ok(badId.status >= 400 && badId.status < 500, JSON.stringify(badId.body))
})

test('campaign patch accepts every optional field together', async () => {
  const { campaign } = await adFixture()
  const { rows } = await query('SELECT version FROM ad_campaigns WHERE id = $1', [campaign.id])
  const patched = await api('PATCH', `/admin/campaigns/${campaign.id}`, {
    body: {
      version: Number(rows[0].version),
      name: `Matrix ${runId} campaign v2`,
      status: 'paused',
      startsAt: new Date(Date.now() - 3_600_000).toISOString(),
      endsAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
      budgetTotal: 2500,
    },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.name, `Matrix ${runId} campaign v2`)
  assert.equal(patched.body.budgetTotal, 2500)
})

test('business patch accepts every optional field together', async () => {
  const category = await query('SELECT id FROM business_categories WHERE is_active ORDER BY sort_order, id LIMIT 1')
  if (!category.rows[0]) return
  const business = await api('POST', '/admin/businesses', {
    body: {
      name: `Matrix ${runId} business`,
      slug: `matrix-${runId}-business`,
      categoryId: String(category.rows[0].id),
      isPublished: false,
    },
  })
  assert.equal(business.status, 201, JSON.stringify(business.body))
  ids.businesses.push(business.body.id)

  const location = await query('SELECT id FROM locations WHERE is_active ORDER BY id LIMIT 1')
  const patched = await api('PATCH', `/admin/businesses/${business.body.id}`, {
    body: {
      name: `Matrix ${runId} business v2`,
      slug: `matrix-${runId}-business-v2`,
      categoryId: String(category.rows[0].id),
      cityId: location.rows[0] ? String(location.rows[0].id) : null,
      tagline: 'شعار',
      description: 'توضیح کسب‌وکار',
      contactEmail: `biz-${runId}@example.test`,
      contactPhone: '+46 123 456',
      websiteUrl: `https://example.test/${runId}`,
      logoUrl: null,
      isPublished: true,
    },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.isPublished, true)
  assert.equal(patched.body.contactPhone, '+46 123 456')
})

test('news patch accepts every optional field together', async () => {
  if (!slugs.newsCategory) return
  const news = await api('POST', '/admin/news', {
    body: {
      title: `Matrix ${runId} news`,
      categorySlug: slugs.newsCategory,
      slug: null,
      sourceSlug: null,
      sourceUrl: null,
      body: 'متن خبر برای آزمون ماتریس فیلدها.',
      readingTime: 2,
      status: 'draft',
      publishedAt: null,
    },
  })
  assert.equal(news.status, 201, JSON.stringify(news.body))
  ids.news.push(news.body.id)

  const patched = await api('PATCH', `/admin/news/${news.body.id}`, {
    body: {
      title: `Matrix ${runId} news v2`,
      slug: `matrix-${runId}-news`,
      categorySlug: slugs.newsCategory,
      sourceSlug: null,
      sourceUrl: `https://example.test/${runId}/source`,
      summary: 'خلاصه تازه خبر',
      titleSv: null,
      excerptSv: null,
      bodySv: null,
      coverImageUrl: null,
      imageAlt: null,
      body: 'متن کامل خبر تازه برای آزمون.',
      readingTime: 3,
      status: 'draft',
      publishedAt: null,
    },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.readingTime, 3)
})

test('job patch accepts every optional field together', async () => {
  if (!slugs.jobCategory) return
  const job = await api('POST', '/admin/jobs', {
    body: {
      title: `Matrix ${runId} job`,
      categorySlug: slugs.jobCategory,
      slug: null,
      citySlug: null,
      employmentType: 'full-time',
      companyName: `Matrix ${runId} co`,
      description: 'شرح شغل برای آزمون ماتریس.',
      salaryMin: null,
      salaryMax: null,
      salaryPeriod: null,
      contactEmail: `matrix-job-${runId}@example.test`,
      applyUrl: null,
      status: 'draft',
      publishedAt: null,
      expiresAt: null,
    },
  })
  assert.equal(job.status, 201, JSON.stringify(job.body))
  ids.jobs.push(job.body.id)

  const patched = await api('PATCH', `/admin/jobs/${job.body.id}`, {
    body: {
      title: `Matrix ${runId} job v2`,
      slug: `matrix-${runId}-job`,
      categorySlug: slugs.jobCategory,
      citySlug: slugs.location,
      employmentType: 'part-time',
      companyName: `Matrix ${runId} co v2`,
      description: 'شرح شغل تازه برای آزمون.',
      isRemote: true,
      salaryMin: 10000,
      salaryMax: 20000,
      salaryPeriod: null,
      salaryCurrency: 'sek',
      contactEmail: `job-${runId}@example.test`,
      applyUrl: null,
      status: 'draft',
      publishedAt: null,
      expiresAt: null,
    },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.isRemote, true)
  assert.equal(patched.body.salaryCurrency, 'SEK')
})

test('classified patch accepts every optional field together', async () => {
  if (!slugs.classifiedCategory) return
  const ad = await api('POST', '/admin/classifieds', {
    body: {
      title: `Matrix ${runId} classified`,
      categorySlug: slugs.classifiedCategory,
      slug: null,
      citySlug: null,
      description: 'توضیح آگهی متفرقه برای آزمون.',
      priceAmount: null,
      priceType: 'negotiable',
      contactName: 'آزمون',
      contactEmail: `matrix-classified-${runId}@example.test`,
      contactPhone: null,
      status: 'draft',
      publishedAt: null,
      expiresAt: null,
    },
  })
  assert.equal(ad.status, 201, JSON.stringify(ad.body))
  ids.classifieds.push(ad.body.id)

  const patched = await api('PATCH', `/admin/classifieds/${ad.body.id}`, {
    body: {
      title: `Matrix ${runId} classified v2`,
      slug: `matrix-${runId}-classified`,
      categorySlug: slugs.classifiedCategory,
      citySlug: slugs.location,
      description: 'توضیح تازه آگهی برای آزمون.',
      priceAmount: 1500,
      priceType: 'negotiable',
      currency: 'sek',
      contactName: 'آزمون',
      contactEmail: `classified-${runId}@example.test`,
      contactPhone: '+46 987 654',
      status: 'draft',
      publishedAt: null,
      expiresAt: null,
    },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.priceType, 'negotiable')
  assert.equal(patched.body.currency, 'SEK')
})

test('ad request meta and content accept every optional field', async () => {
  const created = await api('POST', '/api/ad-requests', {
    body: {
      advertiserName: `Matrix ${runId}`,
      contactName: 'آزمون',
      contactEmail: `matrix-req-${runId}@example.test`,
      placementCode,
      type: 'text-link',
      title: `Matrix ${runId} request`,
      targetUrl: `https://example.test/${runId}`,
    },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  ids.requests.push(created.body.id)

  let version = Number(
    (await query('SELECT version FROM ad_requests WHERE id = $1', [created.body.id])).rows[0].version,
  )
  const meta = await api('PATCH', `/admin/ad-requests/${created.body.id}/meta`, {
    body: { version, assignedTo: adminId, internalNote: 'یادداشت داخلی' },
  })
  assert.equal(meta.status, 200, JSON.stringify(meta.body))

  version = Number(
    (await query('SELECT version FROM ad_requests WHERE id = $1', [created.body.id])).rows[0].version,
  )
  const content = await api('PATCH', `/admin/ad-requests/${created.body.id}/content`, {
    body: {
      version,
      advertiserName: `Matrix ${runId} brand`,
      contactName: 'آزمون تماس',
      contactEmail: `matrix-req2-${runId}@example.test`,
      contactPhone: '+46 111 222',
      message: 'پیام درخواست',
      placementCode,
      type: 'banner',
      title: `Matrix ${runId} request v2`,
      description: 'توضیح درخواست',
      sponsor: 'برند',
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: `https://example.test/${runId}/v2`,
      ctaLabel: 'کلیک',
    },
  })
  assert.equal(content.status, 200, JSON.stringify(content.body))
  assert.equal(content.body.type, 'banner')
})

test('ad request list supports every filter and both paging modes', async () => {
  const created = await api('POST', '/api/ad-requests', {
    body: {
      advertiserName: `Matrix ${runId} filter`,
      contactName: 'آزمون',
      contactEmail: `matrix-filter-${runId}@example.test`,
      placementCode,
      type: 'text-link',
      title: `Matrix ${runId} filter`,
      targetUrl: `https://example.test/${runId}`,
    },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  ids.requests.push(created.body.id)

  const urls = [
    '/admin/ad-requests?status=pending',
    '/admin/ad-requests?assigned=me',
    '/admin/ad-requests?assigned=unassigned',
    '/admin/ad-requests?overdue=only',
    '/admin/ad-requests?duplicates=only',
    '/admin/ad-requests?duplicates=exclude',
    '/admin/ad-requests?sort=newest',
    `/admin/ad-requests?q=${encodeURIComponent('Matrix')}`,
    '/admin/ad-requests?mode=cursor',
    '/admin/ad-requests?mode=cursor&limit=1',
  ]
  for (const url of urls) {
    const response = await api('GET', url)
    assert.equal(response.status, 200, `${url} -> ${response.status} ${JSON.stringify(response.body)}`)
  }

  const offsetPage = await api('GET', '/admin/ad-requests?limit=1&offset=0')
  assert.equal(offsetPage.status, 200)
  const cursorPage = await api('GET', '/admin/ad-requests?mode=cursor&limit=1')
  assert.equal(cursorPage.status, 200)
})

test('listings and content reports accept every filter', async () => {
  const urls = [
    '/admin/listings?kind=job',
    '/admin/listings?kind=classified',
    '/admin/listings?status=active',
    '/admin/listings?q=Matrix',
    '/admin/listings?sort=newest',
    '/admin/listings?mode=cursor&limit=1',
    '/admin/content-reports?status=open',
    '/admin/content-reports?targetType=news',
    '/admin/content-reports?q=spam',
    '/admin/ads?q=Matrix',
    `/admin/ads?placement=${placementCode}`,
    '/admin/ads?state=live',
    '/admin/ads?state=archived',
    '/admin/campaigns?status=active',
    '/admin/news?status=draft',
    '/admin/news?swedish=no',
    '/admin/jobs?status=draft',
    '/admin/classifieds?status=draft',
    '/admin/audit?action=news.create',
  ]
  for (const url of urls) {
    const response = await api('GET', url)
    assert.equal(response.status, 200, `${url} -> ${response.status} ${JSON.stringify(response.body)}`)
  }
})

test('moderator cannot open admin-only endpoints', async () => {
  const forbidden = [
    '/admin/team',
    '/admin/audit',
    '/admin/notifications',
    '/admin/advertisers',
    '/admin/campaigns',
    '/admin/search-gaps',
  ]
  for (const url of forbidden) {
    const response = await api('GET', url, { cookie: modCookie })
    assert.equal(response.status, 403, `${url} -> ${response.status}`)
  }
  const write = await api('POST', '/admin/advertisers', {
    cookie: modCookie,
    body: { name: 'mod attempt', contactEmail: null, websiteUrl: null },
  })
  assert.ok(write.status >= 400 && write.status < 500, JSON.stringify(write.body))
})
