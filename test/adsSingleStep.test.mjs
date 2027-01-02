import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `single-step-ads-${runId}@example.test`
const PASSWORD = 'SingleStepAdsPass123'

let app
let cookie
const createdCampaignIds = new Set()
const createdAdvertiserIds = new Set()

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.195',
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
    remoteAddress: '203.0.113.196',
    payload: { displayName: `SingleStep ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)
})

after(async () => {
  const campaigns = [...createdCampaignIds]
  const advertisers = [...createdAdvertiserIds]
  if (campaigns.length) {
    await query('DELETE FROM ad_placement_waitlist WHERE campaign_id = ANY($1::bigint[])', [campaigns])
    await query(
      'DELETE FROM ad_creative_placements WHERE creative_id IN (SELECT id FROM ad_creatives WHERE campaign_id = ANY($1::bigint[]))',
      [campaigns],
    )
    await query('DELETE FROM ad_creatives WHERE campaign_id = ANY($1::bigint[])', [campaigns])
    await query('DELETE FROM ad_campaigns WHERE id = ANY($1::bigint[])', [campaigns])
  }
  if (advertisers.length) {
    await query('DELETE FROM advertisers WHERE id = ANY($1::bigint[])', [advertisers])
  }
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app.close()
  await closePool()
})

test('single-step POST /admin/ads creates advertiser + active campaign + ad atomically and matches customer search', async () => {
  const customerName = `Cafe Shiraz ${runId}`
  const startsAt = new Date(Date.now() + 200 * 86_400_000).toISOString()
  const endsAt = new Date(Date.now() + 230 * 86_400_000).toISOString()

  const res = await api('POST', '/admin/ads', {
    body: {
      advertiserName: customerName,
      startsAt,
      endsAt,
      type: 'banner',
      title: `پیشنهاد ${runId}`,
      description: '',
      sponsor: '',
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: 'https://shiraz.se',
      ctaLabel: '',
      priority: 0,
      isActive: true,
      placementCodes: ['news-top'],
    },
  })
  assert.equal(res.status, 201, JSON.stringify(res.body))
  createdCampaignIds.add(res.body.campaign.id)
  createdAdvertiserIds.add(res.body.advertiser.id)

  assert.equal(res.body.advertiser.name, customerName)
  assert.equal(res.body.campaign.status, 'active')
  assert.equal(res.body.placements[0], 'news-top')

  // Searching by customer name finds the ad
  const search = await api('GET', `/admin/ads?q=${encodeURIComponent(customerName)}`)
  assert.equal(search.status, 200)
  assert.ok(search.body.items.some((item) => item.id === res.body.id))

  // Reusing same customer name (case-insensitive + whitespace) reuses same advertiser row
  const second = await api('POST', '/admin/ads', {
    body: {
      advertiserName: `  ${customerName.toUpperCase()}  `,
      startsAt: new Date(Date.now() + 240 * 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 260 * 86_400_000).toISOString(),
      type: 'banner',
      title: `پیشنهاد دوم ${runId}`,
      description: '',
      sponsor: '',
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: null,
      ctaLabel: '',
      priority: 0,
      isActive: true,
      placementCodes: ['news-top'],
    },
  })
  assert.equal(second.status, 201, JSON.stringify(second.body))
  createdCampaignIds.add(second.body.campaign.id)
  assert.equal(second.body.advertiser.id, res.body.advertiser.id)
})

test('single-step POST /admin/ads rolls back advertiser and campaign on failure (zero DB orphans)', async () => {
  const ghostName = `Ghost Rollback ${runId}`
  const startsAt = new Date(Date.now() + 300 * 86_400_000).toISOString()
  const endsAt = new Date(Date.now() + 310 * 86_400_000).toISOString()

  // Unknown placement fails inside transaction -> must roll back advertiser + campaign
  const bad = await api('POST', '/admin/ads', {
    body: {
      advertiserName: ghostName,
      startsAt,
      endsAt,
      type: 'text-link',
      title: 'جایگاه ناموجود',
      description: '',
      sponsor: '',
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: 'https://ghost.se',
      ctaLabel: '',
      priority: 0,
      isActive: true,
      placementCodes: ['no-such-placement'],
    },
  })
  assert.equal(bad.status, 422, JSON.stringify(bad.body))

  const { rows: advRows } = await query('SELECT id FROM advertisers WHERE name = $1', [ghostName])
  assert.equal(advRows.length, 0, 'failed POST /admin/ads must not leave orphan advertisers')

  // All 3 formats (including text-link & sponsored-card) now work on any placement like news-top
  const textOnTop = await api('POST', '/admin/ads', {
    body: {
      advertiserName: `Text Top ${runId}`,
      startsAt: new Date(Date.now() + 330 * 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 340 * 86_400_000).toISOString(),
      type: 'text-link',
      title: 'لینک متنی بالای اخبار',
      description: '',
      sponsor: '',
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: 'https://top.se',
      ctaLabel: '',
      priority: 0,
      isActive: true,
      placementCodes: ['news-top'],
    },
  })
  assert.equal(textOnTop.status, 201, JSON.stringify(textOnTop.body))
  createdCampaignIds.add(textOnTop.body.campaign.id)
  createdAdvertiserIds.add(textOnTop.body.advertiser.id)

  // Invalid date range -> 422 before DB insert
  const badDates = await api('POST', '/admin/ads', {
    body: {
      advertiserName: ghostName,
      startsAt: endsAt,
      endsAt: startsAt,
      type: 'banner',
      title: 'بازه غلط',
      description: '',
      sponsor: '',
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: null,
      ctaLabel: '',
      priority: 0,
      isActive: true,
      placementCodes: ['news-top'],
    },
  })
  assert.equal(badDates.status, 422)
})

test('GET /admin/ads/availability supports date ranges + excludeAdId, and PATCH updates customer & dates cleanly', async () => {
  const start = new Date(Date.now() + 400 * 86_400_000).toISOString()
  const end = new Date(Date.now() + 430 * 86_400_000).toISOString()
  const origCustomer = `Edit Me ${runId}`
  const renamedCustomer = `Renamed Cleanly ${runId}`

  const created = await api('POST', '/admin/ads', {
    body: {
      advertiserName: origCustomer,
      startsAt: start,
      endsAt: end,
      type: 'banner',
      title: `ویرایش ${runId}`,
      description: '',
      sponsor: '',
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: null,
      ctaLabel: '',
      priority: 0,
      isActive: true,
      placementCodes: ['news-top'],
    },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  createdCampaignIds.add(created.body.campaign.id)
  createdAdvertiserIds.add(created.body.advertiser.id)

  // Availability with startsAt/endsAt counts the ad; excludeAdId subtracts it
  const availAll = await api(
    'GET',
    `/admin/ads/availability?startsAt=${encodeURIComponent(start)}&endsAt=${encodeURIComponent(end)}`,
  )
  assert.equal(availAll.status, 200, JSON.stringify(availAll.body))
  const topAll = availAll.body.placements.find((p) => p.code === 'news-top')
  assert.ok(topAll.booked >= 1)

  const availExcl = await api(
    'GET',
    `/admin/ads/availability?startsAt=${encodeURIComponent(start)}&endsAt=${encodeURIComponent(end)}&excludeAdId=${created.body.id}`,
  )
  assert.equal(availExcl.status, 200)
  const topExcl = availExcl.body.placements.find((p) => p.code === 'news-top')
  assert.equal(topExcl.booked, topAll.booked - 1)

  // PATCH rejects endsAt <= startsAt
  const badPatch = await api('PATCH', `/admin/ads/${created.body.id}`, {
    body: { startsAt: end, endsAt: start, version: created.body.version },
  })
  assert.equal(badPatch.status, 422)

  // PATCH updates customer name (in place, no orphan advertiser) + dates
  const newEnd = new Date(Date.now() + 460 * 86_400_000).toISOString()
  const patched = await api('PATCH', `/admin/ads/${created.body.id}`, {
    body: {
      advertiserName: renamedCustomer,
      startsAt: start,
      endsAt: newEnd,
      version: created.body.version,
    },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.advertiser.id, created.body.advertiser.id)
  assert.equal(patched.body.advertiser.name, renamedCustomer)
  assert.equal(patched.body.campaign.endsAt.slice(0, 10), newEnd.slice(0, 10))
})
