import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import {
  alertKindLabel,
  enqueueSavedAlertWelcome,
  findCategoryLabel,
  getSavedAlert,
  unsubscribeSavedAlert,
} from '../src/lib/savedAlerts.js'

// شاخه‌های باقی‌مانده: بدنهٔ کاملاً غایب، یادداشت/دلیل تهی در بازبینی، شهر
// ناموجود، صفحه‌بندی cursor و helperهای هشدار جست‌وجو.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `residual-${runId}@example.test`
const PASSWORD = 'ResidualPass123'

let app
let cookie
const created = { advertisers: [], campaigns: [], ads: [], requests: [], businesses: [] }
let placementCode = 'article-bottom'
let jobCategory = null
let classifiedCategory = null

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, absent = false } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.95',
    payload: absent ? undefined : body !== undefined ? JSON.stringify(body) : undefined,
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
    remoteAddress: '203.0.113.96',
    payload: { displayName: `Residual ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)

  const placement = await query(
    "SELECT code FROM ad_placements WHERE is_active AND 'text_link' = ANY(allowed_types) ORDER BY id LIMIT 1",
  )
  placementCode = placement.rows[0]?.code ?? placementCode
  jobCategory = (await query('SELECT slug FROM job_categories WHERE is_active ORDER BY id LIMIT 1')).rows[0]?.slug ?? null
  classifiedCategory =
    (await query('SELECT slug FROM classified_categories WHERE is_active ORDER BY id LIMIT 1')).rows[0]?.slug ??
    null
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
  await query('DELETE FROM notification_outbox WHERE recipient LIKE $1', [`residual-${runId}%`])
  await query('DELETE FROM saved_search_alerts WHERE email LIKE $1', [`residual-${runId}%`])
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

async function adFixture() {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Residual ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  created.advertisers.push(advertiser.body.id)

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `Residual ${runId}`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 10 * 86_400_000).toISOString(),
      budgetTotal: null,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  created.campaigns.push(campaign.body.id)

  const ad = await api('POST', '/admin/ads', {
    body: {
      campaignId: campaign.body.id,
      type: 'text-link',
      title: `Residual ${runId} ad`,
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
  return { advertiser: advertiser.body, campaign: campaign.body, ad: ad.body }
}

async function submitRequest(label) {
  const response = await api('POST', '/api/ad-requests', {
    body: {
      advertiserName: `Residual ${label} ${runId}`,
      contactName: 'آزمون',
      contactEmail: `residual-${label}-${runId}@example.test`,
      placementCode,
      type: 'text-link',
      title: `Residual ${label} ${runId}`,
      targetUrl: `https://example.test/${runId}`,
    },
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  created.requests.push(response.body.id)
  return response.body.id
}

test('mutating endpoints reject a request with no body at all', async () => {
  const { campaign, ad } = await adFixture()
  const business = await api('POST', '/admin/businesses', {
    body: {
      name: `Residual ${runId} business`,
      slug: `residual-${runId}-business`,
      categoryId: String(
        (await query('SELECT id FROM business_categories WHERE is_active ORDER BY sort_order, id LIMIT 1'))
          .rows[0]?.id,
      ),
    },
  })
  assert.equal(business.status, 201, JSON.stringify(business.body))
  created.businesses.push(business.body.id)

  const requestId = await submitRequest('nobody')
  // آگهی/کمپین/درخواست نسخهٔ اجباری دارند؛ بدنهٔ غایب ۴۲۲ است. PATCH
  // کسب‌وکار همه‌فیلدها اختیاری است و بدنهٔ غایب همان «هیچ تغییری» است.
  const cases = [
    ['PATCH', `/admin/ads/${ad.id}`, 422],
    ['PATCH', `/admin/campaigns/${campaign.id}`, 422],
    ['PATCH', `/admin/ad-requests/${requestId}/meta`, 422],
    ['PATCH', `/admin/businesses/${business.body.id}`, 200],
  ]
  for (const [method, url, expected] of cases) {
    const response = await api(method, url, { absent: true })
    assert.equal(
      response.status,
      expected,
      `${url} -> ${response.status} ${JSON.stringify(response.body)}`,
    )
  }
})

test('reject accepts note-only and reason-only payloads', async () => {
  const noteOnly = await submitRequest('note')
  const withNote = await api('POST', `/admin/ad-requests/${noteOnly}/reject`, {
    body: { note: 'فقط یادداشت' },
  })
  assert.equal(withNote.status, 200, JSON.stringify(withNote.body))

  const reasonOnly = await submitRequest('reason')
  const withReason = await api('POST', `/admin/ad-requests/${reasonOnly}/reject`, {
    body: { reason: 'incomplete' },
  })
  assert.equal(withReason.status, 200, JSON.stringify(withReason.body))
})

test('job and classified creation reject an unknown city', async () => {
  const job = await api('POST', '/admin/jobs', {
    body: {
      title: `Residual ${runId} job`,
      categorySlug: jobCategory,
      slug: null,
      citySlug: `no-such-city-${runId}`,
      employmentType: 'full-time',
      companyName: `Residual ${runId}`,
      description: 'شرح شغل برای آزمون شهر ناموجود.',
      salaryMin: null,
      salaryMax: null,
      salaryPeriod: null,
      contactEmail: `residual-job-${runId}@example.test`,
      applyUrl: null,
      status: 'draft',
      publishedAt: null,
      expiresAt: null,
    },
  })
  assert.equal(job.status, 422, JSON.stringify(job.body))

  const classified = await api('POST', '/admin/classifieds', {
    body: {
      title: `Residual ${runId} classified`,
      categorySlug: classifiedCategory,
      slug: null,
      citySlug: `no-such-city-${runId}`,
      description: 'توضیح برای آزمون شهر ناموجود.',
      priceAmount: null,
      priceType: 'negotiable',
      contactName: 'آزمون',
      contactEmail: `residual-classified-${runId}@example.test`,
      contactPhone: null,
      status: 'draft',
      publishedAt: null,
      expiresAt: null,
    },
  })
  assert.equal(classified.status, 422, JSON.stringify(classified.body))
})

test('business create without a category and empty optional ids are rejected or ignored', async () => {
  const missingCategory = await api('POST', '/admin/businesses', {
    body: { name: `Residual ${runId} no cat`, slug: `residual-${runId}-nocat` },
  })
  assert.equal(missingCategory.status, 422, JSON.stringify(missingCategory.body))

  const category = await query(
    'SELECT id FROM business_categories WHERE is_active ORDER BY sort_order, id LIMIT 1',
  )
  const business = await api('POST', '/admin/businesses', {
    body: {
      name: `Residual ${runId} blank city`,
      slug: `residual-${runId}-blank`,
      categoryId: String(category.rows[0].id),
      cityId: '   ',
    },
  })
  assert.equal(business.status, 201, JSON.stringify(business.body))
  created.businesses.push(business.body.id)
  assert.ok(business.body.cityId === null || business.body.cityId === '', String(business.body.cityId))
})

test('cursor paging works with and without filters', async () => {
  for (const url of [
    '/admin/listings?mode=cursor&limit=1',
    '/admin/listings?mode=cursor&limit=1&kind=job',
    '/admin/listings?mode=cursor&limit=1&status=draft',
    '/admin/ad-requests?mode=cursor&limit=1&status=pending',
  ]) {
    const response = await api('GET', url)
    assert.equal(response.status, 200, `${url} -> ${response.status} ${JSON.stringify(response.body)}`)
  }
})

test('saved alert helpers fall back for unknown kinds and empty filters', async () => {
  assert.equal(alertKindLabel('unknown-kind'), 'آگهی')
  assert.equal(await findCategoryLabel('unknown-kind', 'anything'), null)
  assert.equal(await findCategoryLabel('job', null), null)
  assert.equal(await getSavedAlert(randomUUID()), null)
  assert.equal(await unsubscribeSavedAlert(randomUUID()), null)

  const email = `residual-alert-${runId}@example.test`
  await enqueueSavedAlertWelcome({
    email,
    kind: 'job',
    categoryLabel: null,
    q: null,
    token: randomUUID(),
  })
  const { rows } = await query(
    "SELECT payload FROM notification_outbox WHERE recipient = $1 AND template = 'saved_alert_welcome'",
    [email],
  )
  assert.equal(rows[0].payload.q, null)
})
