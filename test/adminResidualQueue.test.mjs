import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// صف‌های keyset، ویرایش چندفیلدی روی ستون‌های NULL و ۴۰۴های شناسهٔ ناموجود.
// هر ردیف مخصوص همین فایل ساخته و در after پاک می‌شود.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `residual-queue-${runId}@example.test`
const PASSWORD = 'ResidualQueuePass123'
const PLACEMENT = `residual-queue-${runId}`
const MISSING = '999999999'

let app
let cookie
let jobCategory
let classifiedCategory
let newsCategory
let companyId
let newsCategorySlug = null
const ids = { jobs: [], classifieds: [], news: [], requests: [], creatives: [] }
const created = { jobs: [], classifieds: [] }

async function api(method, url, { body } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.220',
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

async function makeJob(label, { withExpiry = false } = {}) {
  const job = await api('POST', '/admin/jobs', {
    body: {
      title: `Residual queue ${label} ${runId}`,
      categorySlug: jobCategory,
      slug: `residual-queue-${label}-${runId}`,
      citySlug: null,
      employmentType: 'full-time',
      companyName: `Residual company ${label} ${runId}`,
      description: 'شرح شغل برای تست صف.',
      salaryMin: null,
      salaryMax: null,
      salaryPeriod: null,
      contactEmail: `residual-${label}-${runId}@example.test`,
      applyUrl: null,
      status: 'pending_review',
      publishedAt: null,
      expiresAt: withExpiry ? new Date(Date.now() + 14 * 86_400_000).toISOString() : null,
    },
  })
  assert.equal(job.status, 201, JSON.stringify(job.body))
  ids.jobs.push(job.body.id)
  return job.body
}

async function makeClassified(label) {
  const ad = await api('POST', '/admin/classifieds', {
    body: {
      title: `Residual queue ${label} ${runId}`,
      categorySlug: classifiedCategory,
      slug: `residual-queue-${label}-${runId}`,
      citySlug: null,
      description: 'توضیح آگهی برای تست صف.',
      priceType: 'negotiable',
      priceAmount: null,
      contactName: 'آزمون',
      contactEmail: `residual-class-${label}-${runId}@example.test`,
      contactPhone: null,
      imageUrl: null,
      status: 'pending_review',
      publishedAt: null,
      expiresAt: null,
    },
  })
  assert.equal(ad.status, 201, JSON.stringify(ad.body))
  ids.classifieds.push(ad.body.id)
  return ad.body
}

async function makeRequest(label, { placement = true, email = true } = {}) {
  const request = await api('POST', '/api/ad-requests', {
    body: {
      advertiserName: `Residual queue ${label} ${runId}`,
      contactName: 'آزمون',
      contactPhone: '0700333999',
      contactEmail:
        typeof email === 'string' ? email : email ? `residual-queue-${label}-${runId}@example.test` : null,
      ...(placement
        ? {
            placementCode: PLACEMENT,
            type: 'text-link',
            title: `Residual queue ${label} ${runId}`,
            targetUrl: `https://example.test/${runId}/${label}`,
          }
        : { message: 'درخواست فرم تماس بدون جایگاه' }),
    },
  })
  assert.equal(request.status, 201, JSON.stringify(request.body))
  ids.requests.push(request.body.id)
  return request.body
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.221',
    payload: { displayName: `Residual queue ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  const raw = signup.headers['set-cookie']
  cookie = (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])

  await query(
    `INSERT INTO ad_placements (code, label_fa, max_items, allowed_types, is_active)
     VALUES ($1, 'جایگاه صف باقی‌مانده', 50, ARRAY['text_link']::creative_type[], true)
     ON CONFLICT (code) DO UPDATE SET is_active = true, max_items = 50`,
    [PLACEMENT],
  )
  companyId = (
    await query(
      `INSERT INTO companies (slug, name) VALUES ($1, $2)
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [`residual-queue-company-${runId}`, `Residual queue company ${runId}`],
    )
  ).rows[0].id
  jobCategory = (await query('SELECT slug FROM job_categories WHERE is_active ORDER BY id LIMIT 1')).rows[0]
    .slug
  classifiedCategory = (
    await query('SELECT slug FROM classified_categories WHERE is_active ORDER BY id LIMIT 1')
  ).rows[0].slug
  const newsCategoryRow = (await query('SELECT id, slug FROM news_categories ORDER BY id LIMIT 1')).rows[0]
  newsCategory = String(newsCategoryRow.id)
  newsCategorySlug = newsCategoryRow.slug
})

after(async () => {
  if (ids.requests.length) {
    await query('DELETE FROM notification_outbox WHERE request_id = ANY($1::bigint[])', [ids.requests])
    await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [ids.requests])
  }
  if (ids.jobs.length) await query('DELETE FROM job_ads WHERE id = ANY($1::bigint[])', [ids.jobs])
  if (companyId) await query('DELETE FROM companies WHERE id = $1', [companyId])
  await query('DELETE FROM ad_placements WHERE code = $1', [PLACEMENT])
  if (ids.classifieds.length) {
    await query('DELETE FROM classified_ads WHERE id = ANY($1::bigint[])', [ids.classifieds])
  }
  if (ids.news.length) await query('DELETE FROM news_articles WHERE id = ANY($1::bigint[])', [ids.news])
  await query('DELETE FROM user_recovery_codes WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

test('listings cursor pages through rows with and without filters', async () => {
  await makeJob('a')
  await makeJob('b')
  await makeJob('c')

  const q = encodeURIComponent(runId)
  const firstPage = await api('GET', `/admin/listings?kind=job&mode=cursor&limit=2&q=${q}`)
  assert.equal(firstPage.status, 200, JSON.stringify(firstPage.body))
  assert.equal(firstPage.body.items.length, 2)
  assert.equal(firstPage.body.hasMore, true)
  assert.equal(typeof firstPage.body.nextCursor, 'string')

  const secondPage = await api(
    'GET',
    `/admin/listings?kind=job&mode=cursor&limit=2&q=${q}&cursor=${encodeURIComponent(firstPage.body.nextCursor)}`,
  )
  assert.equal(secondPage.status, 200, JSON.stringify(secondPage.body))
  const seen = [...firstPage.body.items, ...secondPage.body.items].map((row) => String(row.id))
  assert.equal(new Set(seen).size, seen.length, 'cursor pages do not repeat rows')
  assert.ok(seen.length >= 3, JSON.stringify(seen))

  // sort=newest شاخهٔ '<' را می‌زند و بدون kind فیلتر where خالی می‌ماند.
  const newest = await api('GET', `/admin/listings?mode=cursor&limit=2&sort=newest&q=${q}`)
  assert.equal(newest.status, 200, JSON.stringify(newest.body))
  assert.equal(newest.body.items.length, 2)
  assert.equal(typeof newest.body.nextCursor, 'string')

  const unfiltered = await api(
    'GET',
    `/admin/listings?mode=cursor&limit=2&sort=newest&cursor=${encodeURIComponent(newest.body.nextCursor)}`,
  )
  assert.equal(unfiltered.status, 200, JSON.stringify(unfiltered.body))

  const filtered = await api(
    'GET',
    `/admin/listings?mode=cursor&limit=1&sort=oldest&q=${q}&cursor=${encodeURIComponent(newest.body.nextCursor)}`,
  )
  assert.equal(filtered.status, 200, JSON.stringify(filtered.body))
})

test('audit cursor honours filters and walks backwards', async () => {
  const all = await api('GET', '/admin/audit?mode=cursor&limit=2')
  assert.equal(all.status, 200, JSON.stringify(all.body))
  assert.equal(all.body.items.length, 2)
  assert.equal(typeof all.body.nextCursor, 'string')

  const next = await api('GET', `/admin/audit?mode=cursor&limit=2&cursor=${encodeURIComponent(all.body.nextCursor)}`)
  assert.equal(next.status, 200, JSON.stringify(next.body))
  assert.ok(next.body.items.length >= 1)

  const filtered = await api(
    'GET',
    `/admin/audit?mode=cursor&limit=2&entityType=job&cursor=${encodeURIComponent(all.body.nextCursor)}`,
  )
  assert.equal(filtered.status, 200, JSON.stringify(filtered.body))
})

test('ad request queue cursor keeps pending rows before reviewed ones', async () => {
  const pending = await makeRequest('pending')
  const reviewed = await makeRequest('reviewed')
  await query("UPDATE ad_requests SET status = 'approved' WHERE id = $1", [reviewed.id])
  const needsInfo = await makeRequest('needs')
  await query("UPDATE ad_requests SET status = 'needs_info' WHERE id = $1", [needsInfo.id])

  const page = await api('GET', `/admin/ad-requests?mode=cursor&limit=2&q=${encodeURIComponent(runId)}`)
  assert.equal(page.status, 200, JSON.stringify(page.body))
  const firstPageIds = page.body.items.map((row) => String(row.id))
  // صفحهٔ اول باکت ۱ (pending/needs_info) را می‌آورد؛ ردیف approved صفحهٔ بعد است.
  assert.ok(firstPageIds.includes(String(pending.id)), JSON.stringify(firstPageIds))
  assert.ok(firstPageIds.includes(String(needsInfo.id)), JSON.stringify(firstPageIds))
  assert.ok(!firstPageIds.includes(String(reviewed.id)), JSON.stringify(firstPageIds))
  assert.equal(typeof page.body.nextCursor, 'string')

  const afterApproved = await makeRequest('after-approved')

  // دو ردیف approved تا صفحهٔ keyset با باکت صفر هم nextCursor بسازد.
  const reviewedTwo = await makeRequest('reviewed-two')
  await query("UPDATE ad_requests SET status = 'approved' WHERE id = $1", [reviewedTwo.id])
  const approvedPage = await api(
    'GET',
    `/admin/ad-requests?mode=cursor&limit=1&q=${encodeURIComponent(runId)}&status=approved`,
  )
  assert.equal(approvedPage.status, 200, JSON.stringify(approvedPage.body))
  assert.equal(approvedPage.body.items.length, 1)
  assert.equal(typeof approvedPage.body.nextCursor, 'string')

  const nextPage = await api(
    'GET',
    `/admin/ad-requests?mode=cursor&limit=2&q=${encodeURIComponent(runId)}&cursor=${encodeURIComponent(page.body.nextCursor)}`,
  )
  assert.equal(nextPage.status, 200, JSON.stringify(nextPage.body))
  const nextIds = nextPage.body.items.map((row) => String(row.id))
  assert.ok(nextIds.includes(String(reviewed.id)), JSON.stringify(nextIds))
  assert.deepEqual(
    nextIds.filter((id) => firstPageIds.includes(id)),
    [],
    'cursor pages do not repeat rows',
  )

  // cursor با فیلتر هم همان مسیر keyset را می‌رود.
  const filtered = await api(
    'GET',
    `/admin/ad-requests?mode=cursor&limit=1&status=pending&cursor=${encodeURIComponent(page.body.nextCursor ?? '')}`,
  )
  assert.equal(filtered.status, 200, JSON.stringify(filtered.body))
})

test('job patch keeps null columns when fields are omitted and fills them when sent', async () => {
  const job = await makeJob('patch')
  await query(
    `UPDATE job_ads SET employment_type = 'internship', company_name = NULL, contact_email = NULL,
            expires_at = NULL, published_at = NULL, status = 'draft', company_id = $2 WHERE id = $1`,
    [job.id, companyId],
  )

  const minimal = await api('PATCH', `/admin/jobs/${job.id}`, {
    body: { title: `Residual queue renamed ${runId}` },
  })
  assert.equal(minimal.status, 200, JSON.stringify(minimal.body))
  assert.equal(minimal.body.employmentType, 'internship')
  const afterMinimal = await query('SELECT employment_type, company_name, contact_email FROM job_ads WHERE id = $1', [
    job.id,
  ])
  assert.equal(afterMinimal.rows[0].employment_type, 'internship')
  assert.equal(afterMinimal.rows[0].company_name, '')
  assert.equal(afterMinimal.rows[0].contact_email, null)

  const filled = await api('PATCH', `/admin/jobs/${job.id}`, {
    body: {
      companyName: `Residual filled ${runId}`,
      contactEmail: `residual-filled-${runId}@example.test`,
      employmentType: 'part-time',
      expiresAt: new Date(Date.now() + 10 * 86_400_000).toISOString(),
      status: 'active',
    },
  })
  assert.equal(filled.status, 200, JSON.stringify(filled.body))
  const afterFilled = await query(
    'SELECT company_name, contact_email, employment_type, expires_at, published_at, status FROM job_ads WHERE id = $1',
    [job.id],
  )
  assert.equal(afterFilled.rows[0].company_name, `Residual filled ${runId}`)
  assert.equal(afterFilled.rows[0].employment_type, 'part_time')
  assert.ok(afterFilled.rows[0].published_at, 'an active listing gets a published timestamp')
  assert.ok(afterFilled.rows[0].expires_at)

  const drafted = await api('PATCH', `/admin/jobs/${job.id}`, { body: { status: 'draft' } })
  assert.equal(drafted.status, 200, JSON.stringify(drafted.body))
  const afterDraft = await query('SELECT published_at, expires_at FROM job_ads WHERE id = $1', [job.id])
  assert.ok(afterDraft.rows[0].published_at)
  assert.ok(afterDraft.rows[0].expires_at)
})

test('classified patch handles null price and contact columns', async () => {
  const ad = await makeClassified('patch')
  await query(
    `UPDATE classified_ads SET price_amount = NULL, contact_name = NULL, contact_email = NULL,
            contact_phone = '0700333000', expires_at = NULL, published_at = NULL, status = 'draft'
      WHERE id = $1`,
    [ad.id],
  )

  const minimal = await api('PATCH', `/admin/classifieds/${ad.id}`, {
    body: { title: `Residual queue classified ${runId}` },
  })
  assert.equal(minimal.status, 200, JSON.stringify(minimal.body))
  assert.equal(minimal.body.priceAmount, null)
  const row = await query('SELECT price_amount, contact_name, contact_email FROM classified_ads WHERE id = $1', [
    ad.id,
  ])
  assert.equal(row.rows[0].price_amount, null)
  assert.equal(row.rows[0].contact_name, null)
  assert.equal(row.rows[0].contact_email, null)

  const filled = await api('PATCH', `/admin/classifieds/${ad.id}`, {
    body: {
      priceType: 'fixed',
      priceAmount: 1500,
      contactName: 'آزمون دوم',
      contactEmail: `residual-filled-class-${runId}@example.test`,
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      status: 'active',
    },
  })
  assert.equal(filled.status, 200, JSON.stringify(filled.body))
  const afterFilled = await query(
    'SELECT price_amount, contact_name, published_at, expires_at FROM classified_ads WHERE id = $1',
    [ad.id],
  )
  assert.equal(Number(afterFilled.rows[0].price_amount), 1500)
  assert.equal(afterFilled.rows[0].contact_name, 'آزمون دوم')
  assert.ok(afterFilled.rows[0].published_at)
  assert.ok(afterFilled.rows[0].expires_at)

  const drafted = await api('PATCH', `/admin/classifieds/${ad.id}`, {
    body: { status: 'draft', priceType: 'negotiable', priceAmount: '' },
  })
  assert.equal(drafted.status, 200, JSON.stringify(drafted.body))
  assert.equal(drafted.body.priceAmount, null)

})

test('classified patch without a body keeps the stored row', async () => {
  const ad = await makeClassified('nobody')

  const response = await app.inject({
    method: 'PATCH',
    url: `/api/admin/classifieds/${ad.id}`,
    headers: { origin: ORIGIN, cookie },
    remoteAddress: '203.0.113.222',
  })
  assert.equal(response.statusCode, 200, response.body)
  const body = response.json()
  assert.equal(body.title, ad.title)
  assert.equal(body.status, 'pending_review')
})

test('news patch fills a missing published date only when it publishes', async () => {
  const news = await api('POST', '/admin/news', {
    body: {
      title: `Residual queue news ${runId}`,
      slug: `residual-queue-news-${runId}`,
      categoryId: newsCategory,
      categorySlug: newsCategorySlug,
      sourceSlug: null,
      sourceUrl: `https://example.test/${runId}/queue-news`,
      readingTime: 1,
      summary: 'خلاصه',
      body: 'متن خبر برای تست انتشار.',
      coverImageUrl: null,
      status: 'draft',
      publishedAt: null,
    },
  })
  assert.equal(news.status, 201, JSON.stringify(news.body))
  ids.news.push(news.body.id)

  const published = await api('PATCH', `/admin/news/${news.body.id}`, { body: { status: 'published' } })
  assert.equal(published.status, 200, JSON.stringify(published.body))
  assert.equal(typeof published.body.publishedAt, 'string')

  const drafted = await api('PATCH', `/admin/news/${news.body.id}`, {
    body: { status: 'draft', readingTime: '' },
  })
  assert.equal(drafted.status, 200, JSON.stringify(drafted.body))
  assert.ok(drafted.body.publishedAt)
  const readingTime = await query('SELECT reading_time_minutes FROM news_articles WHERE id = $1', [
    news.body.id,
  ])
  assert.equal(readingTime.rows[0].reading_time_minutes, null)
})

test('needs-info content edit returns the request to pending', async () => {
  const request = await makeRequest('content')
  const marked = await api('POST', `/admin/ad-requests/${request.id}/needs-info`, {
    body: { note: 'اطلاعات ناقص است', reason: 'incomplete' },
  })
  assert.equal(marked.status, 200, JSON.stringify(marked.body))
  assert.equal(marked.body.status, 'needs_info')

  const edited = await api('PATCH', `/admin/ad-requests/${request.id}/content`, {
    body: {
      version: marked.body.version,
      advertiserName: `Residual queue content ${runId}`,
      contactName: 'آزمون',
      contactPhone: '0700333111',
      placementCode: PLACEMENT,
      type: 'text-link',
      title: `Residual queue content ${runId}`,
      targetUrl: `https://example.test/${runId}/content`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
    },
  })
  assert.equal(edited.status, 200, JSON.stringify(edited.body))
  assert.equal(edited.body.status, 'pending')

  const pendingEdit = await api('PATCH', `/admin/ad-requests/${request.id}/content`, {
    body: {
      version: edited.body.version,
      advertiserName: `Residual queue content ${runId}`,
      contactName: 'آزمون',
      contactPhone: '0700333222',
      placementCode: PLACEMENT,
      type: 'text-link',
      title: `Residual queue content again ${runId}`,
      targetUrl: `https://example.test/${runId}/content-2`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
    },
  })
  assert.equal(pendingEdit.status, 200, JSON.stringify(pendingEdit.body))
  assert.equal(pendingEdit.body.status, 'pending')
})

test('detail routes answer 404 for missing listings and requests', async () => {
  const listing = await api('GET', `/admin/listings/job/${MISSING}`)
  assert.equal(listing.status, 404, JSON.stringify(listing.body))

  const approve = await api('POST', `/admin/listings/job/${MISSING}/approve`, { body: {} })
  assert.equal(approve.status, 404, JSON.stringify(approve.body))

  const content = await api('PATCH', `/admin/ad-requests/${MISSING}/content`, {
    body: {
      version: 1,
      advertiserName: 'آزمون برند',
      contactName: 'آزمون تماس',
      contactPhone: '0700333000',
      placementCode: PLACEMENT,
      type: 'text-link',
      title: 'آزمون عنوان',
      targetUrl: 'https://example.test/x',
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
    },
  })
  assert.equal(content.status, 404, JSON.stringify(content.body))

  const detail = await api('GET', `/admin/ad-requests/${MISSING}`)
  assert.equal(detail.status, 404, JSON.stringify(detail.body))
})

test('bulk approve reports the incomplete request with its error code', async () => {
  const incomplete = await makeRequest('bulk', { placement: false })
  const response = await api('POST', '/admin/ad-requests/bulk', {
    body: { ids: [incomplete.id], action: 'approve' },
  })
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.equal(response.body.failed, 1)
  assert.equal(response.body.results[0].ok, false)
  assert.equal(response.body.results[0].code, 'request_incomplete')
})

test('approving a request without contact email uses the no-body defaults', async () => {
  const request = await makeRequest('noemail', { placement: true, email: false })

  const response = await app.inject({
    method: 'POST',
    url: `/api/admin/ad-requests/${request.id}/approve`,
    headers: { origin: ORIGIN, cookie },
    remoteAddress: '203.0.113.223',
  })
  assert.equal(response.statusCode, 200, response.body)
  const body = response.json()
  assert.equal(body.status, 'approved')
  assert.equal(Number(body.agreedAmount ?? 0), 0)
})

test('approving a request whose advertiser already exists reuses that advertiser', async () => {
  const email = `residual-adv-${runId}@example.test`
  const advertiser = await query(
    'INSERT INTO advertisers (name, contact_email) VALUES ($1, $2) RETURNING id',
    [`Residual adv ${runId}`, email],
  )
  const request = await makeRequest('existing', { placement: true, email })

  const response = await api('POST', `/admin/ad-requests/${request.id}/approve`, { body: {} })
  assert.equal(response.status, 200, JSON.stringify(response.body))
  const campaign = await query('SELECT advertiser_id FROM ad_campaigns WHERE id = $1', [
    response.body.campaignId,
  ])
  assert.equal(String(campaign.rows[0].advertiser_id), String(advertiser.rows[0].id))

  await query('DELETE FROM ad_creatives WHERE campaign_id = $1', [response.body.campaignId])
  await query('DELETE FROM ad_campaigns WHERE id = $1', [response.body.campaignId])
  await query('DELETE FROM advertisers WHERE id = $1', [advertiser.rows[0].id])
})

test('statistics report a ctr once impressions exist', async () => {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Residual stats ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `Residual stats ${runId}`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      budgetTotal: 100,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  ids.creatives.push(campaign.body.id)
  const advertiserId = advertiser.body.id

  const ad = await api('POST', '/admin/ads', {
    body: {
      campaignId: campaign.body.id,
      type: 'text-link',
      title: `Residual stats ad ${runId}`,
      description: 'توضیح',
      targetUrl: `https://example.test/${runId}/stats`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      priority: 0,
      placementCodes: ['article-bottom'],
      isActive: true,
      queue: true,
    },
  })
  assert.equal(ad.status, 201, JSON.stringify(ad.body))
  const placement = await query("SELECT id FROM ad_placements WHERE code = 'article-bottom'")

  await query(
    `INSERT INTO ad_impressions (creative_id, campaign_id, placement_id, advertiser_id)
     SELECT $1, $2, $3, $4 FROM generate_series(1, 3)`,
    [ad.body.id, campaign.body.id, placement.rows[0].id, advertiserId],
  )
  await query(
    `INSERT INTO ad_clicks (creative_id, campaign_id, placement_id, advertiser_id)
     VALUES ($1, $2, $3, $4)`,
    [ad.body.id, campaign.body.id, placement.rows[0].id, advertiserId],
  )

  const stats = await api('GET', '/admin/stats')
  assert.equal(stats.status, 200, JSON.stringify(stats.body))
  assert.ok(stats.body.events.impressions30d >= 3)
  assert.ok(stats.body.events.ctr > 0)

  await query('DELETE FROM ad_impressions WHERE creative_id = $1', [ad.body.id])
  await query('DELETE FROM ad_clicks WHERE creative_id = $1', [ad.body.id])
  await query('UPDATE ad_creatives SET deleted_at = now() WHERE id = $1', [ad.body.id])
  await query('DELETE FROM ad_creatives WHERE id = $1', [ad.body.id])
  await query('DELETE FROM ad_campaigns WHERE id = $1', [campaign.body.id])
  await query('DELETE FROM advertisers WHERE id = $1', [advertiserId])
})
