import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { runDailyRollup } from '../src/lib/scheduler.js'

// خوشهٔ اولویت ۳: درخواست تبلیغ (فیلدهای تهی/نوع)، رویداد تبلیغ (referer، آگهی
// غیرفعال، جایگاه خالی)، مسیرهای کاری (توکن/id/slug/شهر) و نقشهٔ سایت.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `prio3-${runId}@example.test`
const PASSWORD = 'Prio3Pass123'

let app
let cookie
let jobCategory = null
let placementCode = 'article-bottom'
let emptyPlacementCode = null
let cardPlacementCode = 'article-bottom'
let bannerOnlyPlacementCode = 'article-bottom'
let createdBannerOnlyPlacement = null
const created = { advertisers: [], campaigns: [], ads: [], requests: [] }

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, headers = {}, auth = true } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(auth && cookie ? { cookie } : {}),
      ...headers,
    },
    remoteAddress: '203.0.113.180',
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })
  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed, headers: response.headers, text: response.body }
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.181',
    payload: { displayName: `Prio3 ${runId}`, email: EMAIL, password: PASSWORD },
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
  const empty = await query(
    `SELECT p.code FROM ad_placements p
      WHERE p.is_active
        AND p.code <> $1
        AND NOT EXISTS (SELECT 1 FROM ad_creative_placements cpl WHERE cpl.placement_id = p.id)
      ORDER BY p.id LIMIT 1`,
    [placementCode],
  )
  emptyPlacementCode = empty.rows[0]?.code ?? null
  const card = await query(
    "SELECT code FROM ad_placements WHERE is_active AND allowed_types::text LIKE '%sponsored%' ORDER BY id LIMIT 1",
  )
  cardPlacementCode = card.rows[0]?.code ?? placementCode
  // برای سنجش «قالب ناسازگار»، جایگاهی لازم است که text_link را نپذیرد؛
  // وگرنه وقتی جایگاه کارت خودش لینک متنی هم می‌پذیرد (پایان خبر) تست بی‌معنا
  // سبز می‌شود.
  const bannerOnly = await query(
    `SELECT code FROM ad_placements
      WHERE is_active
        AND 'banner' = ANY(allowed_types)
        AND NOT ('text_link' = ANY(allowed_types))
      ORDER BY id LIMIT 1`,
  )
  if (bannerOnly.rows[0]?.code) {
    bannerOnlyPlacementCode = bannerOnly.rows[0].code
  } else {
    // پس از migration 062 همه جایگاه‌های پایه هر سه قالب را می‌پذیرند؛
    // برای آزمودن رد قالب ناسازگار یک جایگاه فقط-بنر موقت می‌سازیم و در after پاک می‌کنیم.
    createdBannerOnlyPlacement = `prio3-banner-${runId}`
    await query(
      `INSERT INTO ad_placements (code, label_fa, max_items, is_active, allowed_types)
       VALUES ($1, 'جایگاه فقط بنر آزمون', 1, true, ARRAY['banner']::creative_type[])`,
      [createdBannerOnlyPlacement],
    )
    bannerOnlyPlacementCode = createdBannerOnlyPlacement
  }
})

after(async () => {
  if (created.requests.length) {
    await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [created.requests])
  }
  if (createdBannerOnlyPlacement) {
    await query('DELETE FROM ad_placements WHERE code = $1', [createdBannerOnlyPlacement])
  }
  if (created.campaigns.length) {
    await query('DELETE FROM ad_stats_daily WHERE campaign_id = ANY($1::bigint[])', [created.campaigns])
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

async function adFixture({ isActive = true, withPlacement = true } = {}) {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Prio3 ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  created.advertisers.push(advertiser.body.id)

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `Prio3 ${runId}`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
      budgetTotal: 100,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  created.campaigns.push(campaign.body.id)

  const ad = await api('POST', '/admin/ads', {
    body: {
      campaignId: campaign.body.id,
      type: 'text-link',
      title: `Prio3 ${runId} ad`,
      description: 'توضیح',
      targetUrl: `https://example.test/${runId}`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      priority: 0,
      placementCodes: [placementCode],
      isActive,
      queue: true,
    },
  })
  assert.equal(ad.status, 201, JSON.stringify(ad.body))
  created.ads.push(ad.body.id)
  if (!withPlacement) {
    await query('DELETE FROM ad_creative_placements WHERE creative_id = $1', [ad.body.id])
  }
  return { advertiser: advertiser.body, campaign: campaign.body, ad: ad.body }
}

test('ad request accepts blank optional text, empty dimensions and a plain type', async () => {
  const response = await api('POST', '/api/ad-requests', {
    auth: false,
    body: {
      advertiserName: `Prio3 ${runId}`,
      contactName: 'آزمون',
      contactEmail: `prio3-${runId}@example.test`,
      contactPhone: '   ',
      message: '   ',
      placementCode,
      type: 'text-link',
      title: `Prio3 ${runId} blank`,
      sponsor: null,
      imageUrl: null,
      imageWidth: '',
      imageHeight: '',
      ctaLabel: null,
      targetUrl: `https://example.test/${runId}`,
    },
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  created.requests.push(response.body.id)
  const { rows } = await query(
    'SELECT message, sponsor, image_width, image_height, contact_phone FROM ad_requests WHERE id = $1',
    [response.body.id],
  )
  assert.equal(rows[0].message, null)
  assert.equal(rows[0].sponsor, null)
  assert.equal(rows[0].image_width, null)
  assert.equal(rows[0].contact_phone, null)
})

test('ad request maps both creative types and rejects an incompatible one', async () => {
  const card = await api('POST', '/api/ad-requests', {
    auth: false,
    body: {
      advertiserName: `Prio3 ${runId} card`,
      contactName: 'آزمون',
      contactEmail: `prio3-card-${runId}@example.test`,
      placementCode: cardPlacementCode,
      type: 'sponsored-card',
      title: `Prio3 ${runId} card`,
      imageUrl: `https://example.test/${runId}/card.png`,
      imageWidth: 300,
      imageHeight: 200,
      targetUrl: `https://example.test/${runId}/card`,
    },
  })
  assert.equal(card.status, 201, JSON.stringify(card.body))
  created.requests.push(card.body.id)
  const { rows } = await query('SELECT type FROM ad_requests WHERE id = $1', [card.body.id])
  assert.equal(rows[0].type, 'sponsored_card')

  const untyped = await api('POST', '/api/ad-requests', {
    auth: false,
    body: {
      advertiserName: `Prio3 ${runId} untyped`,
      contactName: 'آزمون',
      contactEmail: `prio3-untyped-${runId}@example.test`,
      message: 'درخواست بدون قالب از کلاینت قدیمی',
    },
  })
  assert.equal(untyped.status, 201, JSON.stringify(untyped.body))
  created.requests.push(untyped.body.id)
  const untypedRow = await query('SELECT type, placement_code FROM ad_requests WHERE id = $1', [
    untyped.body.id,
  ])
  assert.equal(untypedRow.rows[0].type, null)
  assert.equal(untypedRow.rows[0].placement_code, null)

  const incompatible = await api('POST', '/api/ad-requests', {
    auth: false,
    body: {
      advertiserName: `Prio3 ${runId} bad`,
      contactName: 'آزمون',
      contactEmail: `prio3-bad-${runId}@example.test`,
      placementCode: bannerOnlyPlacementCode,
      type: 'text-link',
      title: `Prio3 ${runId} bad`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: `https://example.test/${runId}`,
    },
  })
  assert.equal(incompatible.status, 422, JSON.stringify(incompatible.body))
  assert.ok(incompatible.body.fields?.type, JSON.stringify(incompatible.body))
})

test('placements without creatives return empty boards and inactive creatives record nothing', async () => {
  await adFixture()
  if (emptyPlacementCode) {
    const empty = await api('GET', `/api/ads?placement=${emptyPlacementCode}`)
    assert.equal(empty.status, 200, JSON.stringify(empty.body))
    assert.deepEqual(empty.body, [])
  }

  const inactive = await adFixture({ isActive: false })
  const recorded = await api('POST', '/api/ads/impressions', {
    body: { adId: inactive.ad.id, placement: placementCode },
  })
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body))
  assert.equal(recorded.body.recorded, false)
})

test('ad events accept a foreign referer and a null ad id is rejected', async () => {
  const ad = (await adFixture()).ad
  const foreign = await api('POST', '/api/ads/clicks', {
    body: { adId: ad.id, placement: placementCode },
    headers: { referer: 'https://evil.test/page?x=1' },
  })
  assert.ok(foreign.status < 500, JSON.stringify(foreign.body))

  const local = await api('POST', '/api/ads/clicks', {
    body: { adId: ad.id, placement: placementCode },
    headers: { referer: `${ORIGIN}/jobs/1?from=home` },
  })
  assert.equal(local.status, 200, JSON.stringify(local.body))

  const missingId = await api('POST', '/api/ads/impressions', { body: { adId: null } })
  assert.equal(missingId.status, 422, JSON.stringify(missingId.body))
})

test('public job routes validate city, tokens and resolve id or slug', async () => {
  const badCity = await api('POST', '/api/jobs', {
    body: {
      title: `Prio3 ${runId} job`,
      description: 'شرح شغل برای آزمون شهر ناموجود.',
      employmentType: 'full-time',
      companyName: `Prio3 ${runId}`,
      contactEmail: `prio3-job-${runId}@example.test`,
      categorySlug: jobCategory,
      citySlug: `no-such-city-${runId}`,
    },
  })
  assert.equal(badCity.status, 422, JSON.stringify(badCity.body))
  assert.ok(badCity.body.fields?.citySlug, JSON.stringify(badCity.body))

  for (const [method, url] of [
    ['PATCH', '/api/jobs/status/not-a-token'],
    ['POST', '/api/jobs/status/not-a-token/renew'],
    ['POST', '/api/jobs/status/not-a-token/close'],
  ]) {
    const response = await api(method, url, { auth: false, body: {} })
    assert.ok(response.status >= 400 && response.status < 500, `${method} ${url} -> ${response.status}`)
  }

  const byId = await api('GET', '/api/jobs/987654321', { auth: false })
  assert.equal(byId.status, 404)
  const bySlug = await api('GET', `/api/jobs/no-such-${runId}`, { auth: false })
  assert.equal(bySlug.status, 404)
})

test('job list totals work with and without filters', async () => {
  const plain = await api('GET', '/api/jobs?includeTotal=1', { auth: false })
  assert.equal(plain.status, 200, JSON.stringify(plain.body))
  assert.equal(typeof plain.body.total, 'number')

  // جست‌وجو + شمارش: قبلاً به خاطر پارامتر بدون نوع (`42P18`) خطای ۵۰۰ می‌داد.
  const filtered = await api('GET', `/api/jobs?includeTotal=1&q=${encodeURIComponent('Prio3')}`, { auth: false })
  assert.equal(filtered.status, 200, JSON.stringify(filtered.body))
  assert.equal(typeof filtered.body.total, 'number')
  assert.equal(filtered.body.total, filtered.body.items.length)

  const byCategory = await api('GET', `/api/jobs?includeTotal=1&category=${jobCategory}`, { auth: false })
  assert.equal(byCategory.status, 200, JSON.stringify(byCategory.body))
  assert.equal(typeof byCategory.body.total, 'number')
})

test('sitemap keeps its cache header and answers a conditional request', async () => {
  const first = await api('GET', '/api/sitemap/news', { auth: false })
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.match(String(first.headers['cache-control']), /max-age=600/)

  const etag = first.headers.etag
  if (etag) {
    const second = await api('GET', '/api/sitemap/news', {
      auth: false,
      headers: { 'if-none-match': etag },
    })
    assert.ok(second.status === 304 || second.status === 200, String(second.status))
  }

  const categories = await api('GET', '/api/sitemap/news-categories', { auth: false })
  assert.equal(categories.status, 200, JSON.stringify(categories.body))
  assert.ok(Array.isArray(categories.body.items))
})

test('a rollup run with statistics for today reports no days to process', async () => {
  const ad = (await adFixture()).ad
  const placementRow = await query('SELECT id FROM ad_placements WHERE code = $1', [placementCode])
  const campaignRow = await query('SELECT campaign_id FROM ad_creatives WHERE id = $1', [ad.id])
  await query(
    `INSERT INTO ad_stats_daily (day, creative_id, campaign_id, placement_id, impressions, clicks)
     VALUES (current_date, $1, $2, $3, 1, 1)
     ON CONFLICT (day, creative_id, placement_id)
     DO UPDATE SET impressions = 1, clicks = 1`,
    [ad.id, campaignRow.rows[0].campaign_id, placementRow.rows[0].id],
  )

  const result = await runDailyRollup({ logger: { info() {} } })
  assert.equal(result.days, 0)
  assert.equal(result.from, null)
  assert.equal(result.to, null)
})

test('queue capacity exposes pending rows and full flag per placement', async () => {
  const request = await api('POST', '/api/ad-requests', {
    auth: false,
    body: {
      advertiserName: `Prio3 ${runId} capacity`,
      contactName: 'آزمون',
      contactEmail: `prio3-capacity-${runId}@example.test`,
      placementCode,
      message: 'درخواست آزمون نوار ظرفیت',
    },
  })
  assert.equal(request.status, 201, JSON.stringify(request.body))
  created.requests.push(request.body.id)

  const response = await api('GET', '/api/admin/ad-requests/capacity')
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.ok(Array.isArray(response.body.items))

  const row = response.body.items.find((item) => item.code === placementCode)
  assert.ok(row, JSON.stringify(response.body.items.map((item) => item.code)))
  assert.equal(row.maxItems, 1)
  assert.ok(row.pending >= 1, JSON.stringify(row))
  assert.equal(typeof row.full, 'boolean')
  assert.equal(typeof row.label, 'string')
  // هیچ ردیف بی‌جایگاهی نباید جایگاه جعلی بسازد؛ فقط جایگاه‌های واقعی فعال.
  assert.ok(response.body.items.every((item) => item.code && item.code !== 'undefined'))
})
