import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// ورودی‌های مرزی اسکیماهای پنل: شناسهٔ تهی، تلفن/لوگو/ایمیل خالی، بودجهٔ رشتهٔ
// تهی، شهر سفید و منبع ناموجود. هر ادعا پاسخ واقعی API است.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `valid-matrix-${runId}@example.test`
const PASSWORD = 'ValidMatrixPass123'

let app
let cookie
let businessCategoryId = null
let placementCode = 'article-bottom'
// جایگاهی که کارت هم‌شکل محتوا را نمی‌پذیرد؛ برای سنجش «قالب ناسازگار»
// لازم است، چون پایان خبر حالا خودش کارت را قبول می‌کند (migration 044).
let bannerOnlyPlacementCode = 'news-bottom'
const created = { advertisers: [], campaigns: [], businesses: [], news: [] }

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
    remoteAddress: '203.0.113.130',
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
    remoteAddress: '203.0.113.131',
    payload: { displayName: `Valid ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)

  const category = await query(
    'SELECT id FROM business_categories WHERE is_active ORDER BY sort_order, id LIMIT 1',
  )
  businessCategoryId = category.rows[0]?.id ? String(category.rows[0].id) : null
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
  if (created.news.length) await query('DELETE FROM news_articles WHERE id = ANY($1::bigint[])', [created.news])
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

test('campaign creation rejects a null advertiser id', async () => {
  const response = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: null,
      name: `Valid ${runId}`,
      status: 'active',
      startsAt: new Date().toISOString(),
      endsAt: new Date(Date.now() + 86_400_000).toISOString(),
      budgetTotal: null,
    },
  })
  assert.equal(response.status, 422, JSON.stringify(response.body))
})

test('advertiser with a blank email is stored without one', async () => {
  const response = await api('POST', '/admin/advertisers', {
    body: { name: `Valid ${runId} adv`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  created.advertisers.push(response.body.id)
  assert.ok(!response.body.contactEmail, JSON.stringify(response.body.contactEmail))
})

test('campaign patch turns an empty budget string into null', async () => {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Valid ${runId} budget`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  created.advertisers.push(advertiser.body.id)

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `Valid ${runId} campaign`,
      status: 'active',
      startsAt: new Date().toISOString(),
      endsAt: new Date(Date.now() + 10 * 86_400_000).toISOString(),
      budgetTotal: 100,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  created.campaigns.push(campaign.body.id)

  const { rows } = await query('SELECT version FROM ad_campaigns WHERE id = $1', [campaign.body.id])
  const patched = await api('PATCH', `/admin/campaigns/${campaign.body.id}`, {
    body: { version: Number(rows[0].version), budgetTotal: '' },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.budgetTotal, null)
})

test('business validation covers blank phone, bad logo and blank city', async () => {
  if (!businessCategoryId) return

  const badLogo = await api('POST', '/admin/businesses', {
    body: {
      name: `Valid ${runId} logo`,
      slug: `valid-${runId}-logo`,
      categoryId: businessCategoryId,
      logoUrl: 'ftp://example.test/logo.png',
    },
  })
  assert.equal(badLogo.status, 422, JSON.stringify(badLogo.body))

  const blankPhone = await api('POST', '/admin/businesses', {
    body: {
      name: `Valid ${runId} phone`,
      slug: `valid-${runId}-phone`,
      categoryId: businessCategoryId,
      contactPhone: '',
      cityId: '',
    },
  })
  assert.equal(blankPhone.status, 201, JSON.stringify(blankPhone.body))
  created.businesses.push(blankPhone.body.id)
  assert.ok(!blankPhone.body.contactPhone, JSON.stringify(blankPhone.body.contactPhone))

  const { rows } = await query('SELECT tagline FROM companies WHERE id = $1', [blankPhone.body.id])
  assert.equal(rows[0].tagline, null)
})

test('business patch trims a whitespace tagline to null', async () => {
  if (!businessCategoryId) return
  const business = await api('POST', '/admin/businesses', {
    body: {
      name: `Valid ${runId} tagline`,
      slug: `valid-${runId}-tagline`,
      categoryId: businessCategoryId,
      tagline: 'شعار اولیه',
    },
  })
  assert.equal(business.status, 201, JSON.stringify(business.body))
  created.businesses.push(business.body.id)

  const patched = await api('PATCH', `/admin/businesses/${business.body.id}`, {
    body: { tagline: '   ' },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.ok(!patched.body.tagline, JSON.stringify(patched.body.tagline))
})

test('news rejects an unknown source and an empty contact pair is refused', async () => {
  const category = await query('SELECT slug FROM news_categories ORDER BY id LIMIT 1')
  const source = await api('POST', '/admin/news', {
    body: {
      title: `Valid ${runId} news`,
      categorySlug: category.rows[0]?.slug,
      sourceSlug: `no-such-source-${runId}`,
      slug: null,
      sourceUrl: null,
      body: 'متن خبر برای آزمون منبع ناموجود.',
      readingTime: 2,
      status: 'draft',
      publishedAt: null,
    },
  })
  assert.equal(source.status, 422, JSON.stringify(source.body))

  const noContact = await api('POST', '/api/ad-requests', {
    body: {
      advertiserName: `Valid ${runId}`,
      contactName: 'آزمون',
      contactEmail: null,
      contactPhone: null,
      placementCode,
      type: 'text-link',
      title: `Valid ${runId}`,
    },
  })
  assert.equal(noContact.status, 422, JSON.stringify(noContact.body))
})

test('creative creation rejects an unknown campaign and an incompatible format', async () => {
  const unknownCampaign = await api('POST', '/admin/ads', {
    body: {
      campaignId: 987654321,
      type: 'text-link',
      title: `Valid ${runId} ad`,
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
  assert.equal(unknownCampaign.status, 422, JSON.stringify(unknownCampaign.body))
  assert.ok(unknownCampaign.body.fields?.campaignId, JSON.stringify(unknownCampaign.body))

  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Valid ${runId} fmt`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  created.advertisers.push(advertiser.body.id)
  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `Valid ${runId} fmt`,
      status: 'active',
      startsAt: new Date().toISOString(),
      endsAt: new Date(Date.now() + 10 * 86_400_000).toISOString(),
      budgetTotal: 100,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  created.campaigns.push(campaign.body.id)

  await query("UPDATE ad_placements SET allowed_types = ARRAY['banner']::creative_type[] WHERE code = $1", [
    bannerOnlyPlacementCode,
  ])
  try {
    const wrongFormat = await api('POST', '/admin/ads', {
      body: {
        campaignId: campaign.body.id,
        type: 'sponsored-card',
        title: `Valid ${runId} fmt ad`,
        description: 'توضیح',
        targetUrl: null,
        imageUrl: null,
        imageWidth: null,
        imageHeight: null,
        priority: 0,
        placementCodes: [bannerOnlyPlacementCode],
        isActive: true,
        queue: true,
      },
    })
    assert.equal(wrongFormat.status, 422, JSON.stringify(wrongFormat.body))
    assert.ok(wrongFormat.body.fields?.placementCodes, JSON.stringify(wrongFormat.body))
  } finally {
    await query(
      "UPDATE ad_placements SET allowed_types = ARRAY['banner', 'sponsored_card', 'text_link']::creative_type[] WHERE code = $1",
      [bannerOnlyPlacementCode],
    )
  }
})
