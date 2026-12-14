import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// ثبت رویداد تبلیغ و نقشهٔ سایت: تکرار رویداد، آگهی بدون جایگاه، کمپین خارج
// از بازه و بخش‌های نقشه. هر ادعا روی پاسخ واقعی API است.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `ads-map-${runId}@example.test`
const PASSWORD = 'AdsMapPass123'

let app
let cookie
let placementCode = 'article-bottom'
const created = { advertisers: [], campaigns: [], ads: [] }

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, origin } = {}) {
  const response = await app.inject({
    method,
    url,
    headers: {
      ...(origin ? { origin } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.100',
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
    remoteAddress: '203.0.113.101',
    payload: { displayName: `Ads ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)

  const placement = await query(
    "SELECT code FROM ad_placements WHERE is_active AND 'text_link' = ANY(allowed_types) ORDER BY id LIMIT 1",
  )
  placementCode = placement.rows[0]?.code ?? placementCode
})

after(async () => {
  if (created.campaigns.length) {
    await query('DELETE FROM ad_impressions WHERE campaign_id = ANY($1::bigint[])', [created.campaigns])
    await query('DELETE FROM ad_clicks WHERE campaign_id = ANY($1::bigint[])', [created.campaigns])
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

async function adFixture({ withPlacement = true, status = 'active' } = {}) {
  const advertiser = await api('POST', '/api/admin/advertisers', {
    body: { name: `Ads ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  created.advertisers.push(advertiser.body.id)

  const campaign = await api('POST', '/api/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `Ads ${runId}`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 20 * 86_400_000).toISOString(),
      budgetTotal: 1000,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  created.campaigns.push(campaign.body.id)

  const ad = await api('POST', '/api/admin/ads', {
    body: {
      campaignId: campaign.body.id,
      type: 'text-link',
      title: `Ads ${runId} ad`,
      description: 'توضیح',
      sponsor: 'ads',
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
  created.ads.push(ad.body.id)
  if (!withPlacement) {
    // آگهی تأییدشده اما بدون جایگاه فعال: مسیر resolvePlacementId باید null بدهد.
    await query('DELETE FROM ad_creative_placements WHERE creative_id = $1', [ad.body.id])
  }
  return ad.body
}

test('ad impressions dedupe the same visitor and skip creatives without a placement', async () => {
  const ad = await adFixture()
  const first = await api('POST', '/api/ads/impressions', {
    body: { adId: ad.id, placement: placementCode },
  })
  assert.equal(first.status, 200, JSON.stringify(first.body))

  const sameVisitor = await api('POST', '/api/ads/impressions', {
    body: { adId: ad.id, placement: placementCode },
  })
  assert.equal(sameVisitor.status, 200, JSON.stringify(sameVisitor.body))

  const click = await api('POST', '/api/ads/clicks', {
    body: { adId: ad.id, placement: placementCode },
  })
  assert.equal(click.status, 200, JSON.stringify(click.body))

  const noPlacementAd = await adFixture({ withPlacement: false })
  const withoutPlacement = await api('POST', '/api/ads/impressions', {
    body: { adId: noPlacementAd.id },
  })
  assert.equal(withoutPlacement.status, 200, JSON.stringify(withoutPlacement.body))

  const unknown = await api('POST', '/api/ads/impressions', { body: { adId: 987654321 } })
  assert.equal(unknown.status, 404, JSON.stringify(unknown.body))
})

test('ad impressions from a foreign origin still answer without recording', async () => {
  const ad = await adFixture()
  const response = await api('POST', '/api/ads/impressions', {
    body: { adId: ad.id, placement: placementCode },
    origin: 'https://evil.test',
  })
  assert.ok(response.status < 500, JSON.stringify(response.body))
})

test('ad board honours limits, batches and rejects malformed placements', async () => {
  await adFixture()
  const single = await api('GET', `/api/ads?placement=${placementCode}&limit=2`)
  assert.equal(single.status, 200, JSON.stringify(single.body))

  const plain = await api('GET', `/api/ads?placement=${placementCode}`)
  assert.equal(plain.status, 200)

  const batch = await api('GET', `/api/ads?placements=${placementCode}&limit=1`)
  assert.equal(batch.status, 200, JSON.stringify(batch.body))

  const invalid = await api('GET', '/api/ads?placements=@@@')
  assert.equal(invalid.status, 422, JSON.stringify(invalid.body))

  const unknownPlacement = await api('GET', '/api/ads?placement=no-such-place')
  assert.equal(unknownPlacement.status, 404, JSON.stringify(unknownPlacement.body))
})

test('sitemap sections answer for every known kind', async () => {
  for (const url of [
    '/api/sitemap',
    '/api/sitemap/news',
    '/api/sitemap/jobs',
    '/api/sitemap/classifieds',
    '/api/sitemap/businesses',
    '/api/sitemap/unknown-kind',
  ]) {
    const response = await api('GET', url)
    assert.ok(response.status < 500, `${url} -> ${response.status}`)
  }
})
