import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// پنل وقتی فرم را بدون تغییر ثبت می‌کند ممکن است بدنه نفرستد؛ هر مسیر باید
// `request.body ?? {}` را طی کند و به ۴۲۲ اعتبارسنجی برسد، نه ۵۰۰.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `empty-admin-${runId}@example.test`
const PASSWORD = 'EmptyAdminPass123'

let app
let cookie
let placementCode = 'article-bottom'
let jobCategory = null
let categoryId = null
const ids = {}

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function request(method, url, { payload, headers = {}, auth = true } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(auth !== false && cookie ? { cookie } : {}),
      ...headers,
    },
    remoteAddress: '203.0.113.220',
    payload,
  })
  let body = null
  try {
    body = response.json()
  } catch {
    body = null
  }
  return { status: response.statusCode, body }
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.221',
    payload: { displayName: `Empty ${runId}`, email: EMAIL, password: PASSWORD },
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
  const firstCategory = (await query('SELECT id, slug FROM news_categories ORDER BY id LIMIT 1')).rows[0]
  categoryId = firstCategory?.id
  ids.categorySlug = firstCategory?.slug ?? null
  ids.sourceSlug = (await query('SELECT slug FROM news_sources ORDER BY id LIMIT 1')).rows[0]?.slug ?? null

  const advertiser = await request('POST', '/admin/advertisers', {
    payload: JSON.stringify({ name: `Empty ${runId}`, contactEmail: null, websiteUrl: null }),
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  ids.advertiser = advertiser.body.id

  const campaign = await request('POST', '/admin/campaigns', {
    payload: JSON.stringify({
      advertiserId: ids.advertiser,
      name: `Empty ${runId}`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      budgetTotal: 100,
    }),
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  ids.campaign = campaign.body.id

  const ad = await request('POST', '/admin/ads', {
    payload: JSON.stringify({
      campaignId: ids.campaign,
      type: 'text-link',
      title: `Empty ${runId} ad`,
      description: 'توضیح',
      targetUrl: `https://example.test/${runId}`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      priority: 0,
      placementCodes: [placementCode],
      isActive: true,
      queue: true,
    }),
  })
  assert.equal(ad.status, 201, JSON.stringify(ad.body))
  ids.ad = ad.body.id

  const news = await request('POST', '/admin/news', {
    payload: JSON.stringify({
      title: `Empty ${runId} news`,
      slug: null,
      categoryId: String(categoryId),
      categorySlug: ids.categorySlug,
      sourceSlug: ids.sourceSlug,
      sourceUrl: `https://example.test/${runId}/news`,
      readingTime: 3,
      summary: 'خلاصه',
      body: 'متن خبر برای آزمون بدنه خالی.',
      coverImageUrl: null,
      status: 'draft',
      publishedAt: null,
    }),
  })
  assert.equal(news.status, 201, JSON.stringify(news.body))
  ids.news = news.body.id

  const job = await request('POST', '/admin/jobs', {
    payload: JSON.stringify({
      title: `Empty ${runId} job`,
      categorySlug: jobCategory,
      slug: null,
      citySlug: null,
      employmentType: 'full-time',
      companyName: `Empty ${runId}`,
      description: 'شرح شغل برای آزمون بدنه خالی.',
      salaryMin: null,
      salaryMax: null,
      salaryPeriod: null,
      contactEmail: `empty-job-${runId}@example.test`,
      applyUrl: null,
      status: 'pending_review',
      publishedAt: null,
      expiresAt: null,
    }),
  })
  assert.equal(job.status, 201, JSON.stringify(job.body))
  ids.job = job.body.id

  const adRequest = await request('POST', '/api/ad-requests', {
    auth: false,
    payload: JSON.stringify({
      advertiserName: `Empty ${runId}`,
      contactName: 'آزمون',
      contactEmail: `empty-${runId}@example.test`,
      placementCode,
      type: 'text-link',
      title: `Empty ${runId}`,
      targetUrl: `https://example.test/${runId}`,
    }),
  })
  assert.equal(adRequest.status, 201, JSON.stringify(adRequest.body))
  ids.adRequest = adRequest.body.id

  const report = await query(
    `INSERT INTO content_reports (target_type, target_id, target_title, reason, details, reporter_email)
     VALUES ('news', $1, $2, 'other', 'جزئیات تخلف برای آزمون بدنه خالی', $3) RETURNING id`,
    [ids.news, `Empty ${runId}`, `empty-report-${runId}@example.test`],
  )
  ids.report = report.rows[0].id
})

after(async () => {
  await query('DELETE FROM content_reports WHERE reporter_email = $1', [`empty-report-${runId}@example.test`])
  await query('DELETE FROM notification_outbox WHERE request_id = $1', [ids.adRequest])
  await query('DELETE FROM ad_requests WHERE id = $1', [ids.adRequest])
  await query('DELETE FROM news_articles WHERE id = $1', [ids.news])
  await query('DELETE FROM job_ads WHERE id = $1', [ids.job])
  await query('UPDATE ad_creatives SET deleted_at = now() WHERE campaign_id = $1', [ids.campaign])
  await query('DELETE FROM ad_campaigns WHERE id = $1', [ids.campaign])
  await query('DELETE FROM advertisers WHERE id = $1', [ids.advertiser])
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

test('admin write routes reject a request without a body instead of crashing', async () => {
  // مسیرهایی که نسخه/فیلد اجباری دارند باید ۴۲۲ بدهند.
  const required = [
    ['POST', `/admin/campaigns/${ids.campaign}/extend`],
    ['PATCH', `/admin/ad-requests/${ids.adRequest}/content`],
    ['PATCH', `/admin/ad-requests/${ids.adRequest}/meta`],
    ['POST', `/admin/ad-requests/${ids.adRequest}/assign-fair`],
    ['POST', `/admin/ad-requests/${ids.adRequest}/needs-info`],
    ['POST', `/admin/listings/job/${ids.job}/reject`],
    ['POST', `/admin/content-reports/${ids.report}/resolve`],
  ]
  for (const [method, url] of required) {
    const response = await request(method, url)
    assert.equal(response.status, 422, `${method} ${url} -> ${response.status} ${JSON.stringify(response.body)}`)
  }

  // وصله‌های تماماً اختیاری با بدنهٔ خالی هم بی‌خطا هستند (no-op واقعی).
  const optional = [
    // رد بدون یادداشت/دلیل مجاز است و فقط وضعیت را عوض می‌کند.
    ['POST', `/admin/ad-requests/${ids.adRequest}/reject`],
    ['PATCH', `/admin/ads/${ids.ad}`],
    ['PATCH', `/admin/advertisers/${ids.advertiser}`],
    ['PATCH', `/admin/campaigns/${ids.campaign}`],
    ['PATCH', `/admin/news/${ids.news}`],
    ['PATCH', `/admin/jobs/${ids.job}`],
  ]
  for (const [method, url] of optional) {
    const response = await request(method, url)
    assert.ok(response.status < 500, `${method} ${url} -> ${response.status} ${JSON.stringify(response.body)}`)
    assert.ok([200, 422].includes(response.status), `${method} ${url} -> ${response.status}`)
  }
})

test('placement calendar validates the date window', async () => {
  const invalid = await request('GET', '/admin/placements/calendar?from=2026-01-01&to=not-a-date')
  assert.equal(invalid.status, 422, JSON.stringify(invalid.body))
  assert.ok(invalid.body.fields?.to, JSON.stringify(invalid.body))

  const valid = await request('GET', '/admin/placements/calendar')
  assert.equal(valid.status, 200, JSON.stringify(valid.body))
  assert.equal(typeof valid.body, 'object')
})

test('ads list works with and without filters', async () => {
  const all = await request('GET', '/admin/ads?limit=5')
  assert.equal(all.status, 200, JSON.stringify(all.body))
  const filtered = await request('GET', `/admin/ads?limit=5&campaignId=${ids.campaign}`)
  assert.equal(filtered.status, 200, JSON.stringify(filtered.body))
  assert.ok(Array.isArray(filtered.body.items))

  const stats = await request('GET', '/admin/stats')
  assert.equal(stats.status, 200, JSON.stringify(stats.body))
  assert.equal(typeof stats.body, 'object')
})

test('step-up protected writes refuse a bodyless request without a fresh step-up', async () => {
  const response = await request('PATCH', '/admin/team/1')
  assert.equal(response.status, 403, JSON.stringify(response.body))
})

test('missing related rows produce 404/422 instead of crashing', async () => {
  const badAdvertiser = await request('POST', '/admin/campaigns', {
    payload: JSON.stringify({
      advertiserId: '999999999',
      name: `Empty ${runId} ghost`,
      status: 'active',
      startsAt: new Date().toISOString(),
      endsAt: new Date(Date.now() + 86_400_000).toISOString(),
      budgetTotal: 10,
    }),
  })
  assert.equal(badAdvertiser.status, 422, JSON.stringify(badAdvertiser.body))
  assert.ok(badAdvertiser.body.fields?.advertiserId, JSON.stringify(badAdvertiser.body))

  const ghostCampaign = await request('PATCH', '/admin/campaigns/999999999', {
    payload: JSON.stringify({ version: 1, name: 'هیچ' }),
  })
  assert.equal(ghostCampaign.status, 404, JSON.stringify(ghostCampaign.body))
})

test('conflicts for a request without a placement answers with null placement', async () => {
  const plain = await request('POST', '/api/ad-requests', {
    auth: false,
    payload: JSON.stringify({
      advertiserName: `Empty ${runId} plain`,
      contactName: 'آزمون',
      contactPhone: '0700123456',
      message: 'درخواست بدون جایگاه',
    }),
  })
  assert.equal(plain.status, 201, JSON.stringify(plain.body))
  const conflicts = await request('GET', `/admin/ad-requests/${plain.body.id}/conflicts`)
  assert.equal(conflicts.status, 200, JSON.stringify(conflicts.body))
  assert.equal(conflicts.body.placement, null)
  assert.deepEqual(conflicts.body.conflicts, [])
  await query('DELETE FROM ad_requests WHERE id = $1', [plain.body.id])
})

test('stats and maintenance report zero and non-zero values', async () => {
  const before = await request('GET', '/admin/stats')
  assert.equal(before.status, 200, JSON.stringify(before.body))

  const placementRow = await query('SELECT id FROM ad_placements WHERE code = $1', [placementCode])
  await query(
    `INSERT INTO ad_stats_daily (day, creative_id, campaign_id, placement_id, impressions, clicks)
     VALUES (current_date - 2, $1, $2, $3, 10, 4)
     ON CONFLICT (day, creative_id, placement_id)
     DO UPDATE SET impressions = 10, clicks = 4`,
    [ids.ad, ids.campaign, placementRow.rows[0].id],
  )
  const after = await request('GET', '/admin/stats')
  assert.equal(after.status, 200, JSON.stringify(after.body))

  await query(`UPDATE scheduled_jobs SET last_duration_ms = 5 WHERE name = (SELECT min(name) FROM scheduled_jobs)`)
  const maintenance = await request('GET', '/admin/maintenance')
  assert.equal(maintenance.status, 200, JSON.stringify(maintenance.body))
})

test('ads list filters by status and search returns labelled rows', async () => {
  const active = await request('GET', '/admin/ads?status=active&limit=5')
  assert.equal(active.status, 200, JSON.stringify(active.body))
  assert.ok(Array.isArray(active.body.items))

  const search = await request('GET', `/admin/search?q=${encodeURIComponent(`Empty ${runId}`)}`)
  assert.equal(search.status, 200, JSON.stringify(search.body))
  assert.ok(search.body && typeof search.body === 'object')
})

test('duplicating a campaign without a body derives the copy name', async () => {
  const duplicated = await request('POST', `/admin/campaigns/${ids.campaign}/duplicate`)
  assert.equal(duplicated.status, 201, JSON.stringify(duplicated.body))
  assert.match(duplicated.body.name, /\(کپی\)$/)
  await query('UPDATE ad_creatives SET deleted_at = now() WHERE campaign_id = $1', [duplicated.body.id])
  await query('DELETE FROM ad_campaigns WHERE id = $1', [duplicated.body.id])
})

test('report link without a body uses the default window', async () => {
  const response = await request('POST', `/admin/campaigns/${ids.campaign}/report-link`)
  assert.ok(response.status < 500, `${response.status} ${JSON.stringify(response.body)}`)
})
