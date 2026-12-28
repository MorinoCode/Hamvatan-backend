import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, pool, query } from '../src/db/pool.js'

// پوشش مسیرهای پنل مدیریت که آزمون‌های دامنه‌ای جداگانه نداشتند:
// آگهی/کمپین/جایگاه، جریان درخواست تبلیغات، دایرکتوری کسب‌وکار، تیم،
// تاریخچه، صندوق اعلان و گزارش. هر ادعا روی پاسخ واقعی API یا ردیف دیتابیس است.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `cov-admin-${runId}@example.test`
const MODERATOR_EMAIL = `cov-mod-${runId}@example.test`
const PASSWORD = 'CoverageAdmin123'
const NAME = `Coverage ${runId}`

let app
let adminCookie
let moderatorCookie
let adminId
let moderatorId
let businessCategoryId
let locationId
let placementCode
const created = {
  advertisers: [],
  campaigns: [],
  ads: [],
  requests: [],
  businesses: [],
  reports: [],
}

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, cookie = adminCookie, origin } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      ...(origin ? { origin } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.200',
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

async function signup(email, displayName, role) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.201',
    payload: { displayName, email, password: PASSWORD },
  })
  assert.equal(response.statusCode, 201, response.body)
  if (role) await query('UPDATE users SET role = $1 WHERE email = $2', [role, email])
  return cookieOf(response)
}

async function createAdvertiser(overrides = {}) {
  const response = await api('POST', '/admin/advertisers', {
    body: {
      name: `${NAME} advertiser`,
      contactEmail: `adv-${runId}@example.test`,
      websiteUrl: null,
      ...overrides,
    },
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  created.advertisers.push(response.body.id)
  return response.body
}

async function createCampaign(advertiserId, overrides = {}) {
  const response = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId,
      name: `${NAME} campaign`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      budgetTotal: 5000,
      ...overrides,
    },
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  created.campaigns.push(response.body.id)
  return response.body
}

async function createAd(campaignId, overrides = {}) {
  const response = await api('POST', '/admin/ads', {
    body: {
      campaignId,
      type: 'text-link',
      title: `${NAME} ad`,
      description: 'توضیح آگهی آزمون',
      sponsor: NAME,
      targetUrl: `https://example.test/${runId}`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      priority: 0,
      placementCodes: [placementCode],
      isActive: true,
      ...overrides,
    },
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  created.ads.push(response.body.id)
  return response.body
}

async function submitRequest(overrides = {}) {
  const response = await api('POST', '/api/ad-requests', {
    cookie: null,
    origin: ORIGIN,
    body: {
      advertiserName: `${NAME} request`,
      contactName: 'آزمون پوشش',
      contactEmail: `req-${runId}-${created.requests.length}@example.test`,
      placementCode,
      type: 'text-link',
      title: `${NAME} request ${created.requests.length}`,
      targetUrl: `https://example.test/${runId}`,
      ...overrides,
    },
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  created.requests.push(response.body.id)
  const { rows } = await query('SELECT version FROM ad_requests WHERE id = $1', [response.body.id])
  return { ...response.body, version: Number(rows[0].version) }
}

before(async () => {
  app = await buildApp({ logger: false })
  adminCookie = await signup(ADMIN_EMAIL, 'مدیر پوشش', 'admin')
  moderatorCookie = await signup(MODERATOR_EMAIL, 'ناظر پوشش', 'moderator')
  const admin = await query('SELECT id FROM users WHERE email = $1', [ADMIN_EMAIL])
  const moderator = await query('SELECT id FROM users WHERE email = $1', [MODERATOR_EMAIL])
  adminId = String(admin.rows[0].id)
  moderatorId = String(moderator.rows[0].id)
  await query("UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE email = ANY($1)", [
    [ADMIN_EMAIL, MODERATOR_EMAIL],
  ])
  const category = await query(
    'SELECT id FROM business_categories WHERE is_active ORDER BY sort_order, id LIMIT 1',
  )
  businessCategoryId = String(category.rows[0].id)
  const location = await query('SELECT id FROM locations WHERE is_active ORDER BY id LIMIT 1')
  locationId = String(location.rows[0].id)
  const placement = await query(
    "SELECT code FROM ad_placements WHERE is_active AND 'text_link' = ANY(allowed_types) ORDER BY id LIMIT 1",
  )
  placementCode = placement.rows[0]?.code ?? 'article-bottom'
})

after(async () => {
  // audit عمداً نمی‌پاکیم؛ زنجیره hash با حذف می‌شکند.
  await query('DELETE FROM notification_outbox WHERE recipient LIKE $1', [`req-${runId}-%`])
  await query('DELETE FROM ad_report_links WHERE campaign_id = ANY($1::bigint[])', [created.campaigns])
  await query(
    `UPDATE ad_creatives SET deleted_at = now() WHERE campaign_id = ANY($1::bigint[])`,
    [created.campaigns],
  )
  await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [created.requests])
  await query('DELETE FROM ad_campaigns WHERE id = ANY($1::bigint[])', [created.campaigns])
  await query('DELETE FROM advertisers WHERE id = ANY($1::bigint[])', [created.advertisers])
  await query('DELETE FROM companies WHERE id = ANY($1::bigint[])', [created.businesses])
  await query('DELETE FROM content_reports WHERE id = ANY($1::bigint[])', [created.reports])
  await query('DELETE FROM users WHERE email = ANY($1)', [[ADMIN_EMAIL, MODERATOR_EMAIL]])
  await app.close()
  await closePool()
})

test('admin dashboard and maintenance expose real scheduler state', async () => {
  const stats = await api('GET', '/admin/stats')
  assert.equal(stats.status, 200)
  assert.equal(typeof stats.body.counts.news, 'number')
  assert.equal(typeof stats.body.events.ctr, 'number')
  assert.equal(stats.headers['cache-control'], 'no-store')

  const maintenance = await api('GET', '/admin/maintenance')
  assert.equal(maintenance.status, 200)
  assert.ok(maintenance.body.scheduler.tickMs > 0)
  assert.ok(Array.isArray(maintenance.body.jobs))
  assert.ok(Array.isArray(maintenance.body.partitions.months))
})

test('advertiser create/list/patch keeps values and rejects unknown id', async () => {
  const advertiser = await createAdvertiser({ websiteUrl: 'https://example.test/adv' })
  assert.equal(advertiser.name, `${NAME} advertiser`)

  const list = await api('GET', '/admin/advertisers?limit=100')
  assert.equal(list.status, 200)
  assert.ok(list.body.items.some((item) => item.id === advertiser.id))

  const patched = await api('PATCH', `/admin/advertisers/${advertiser.id}`, {
    body: { name: `${NAME} renamed`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(patched.status, 200)
  assert.equal(patched.body.name, `${NAME} renamed`)
  assert.equal(patched.body.contactEmail, '')

  const missing = await api('PATCH', '/admin/advertisers/999999999', { body: { name: 'xx' } })
  assert.equal(missing.status, 404)

  const invalid = await api('POST', '/admin/advertisers', { body: { name: 'x' } })
  assert.equal(invalid.status, 422)
})

test('campaign lifecycle: create, list filters, patch, extend, duplicate, report link', async () => {
  const advertiser = await createAdvertiser()
  const campaign = await createCampaign(advertiser.id)
  assert.equal(campaign.status, 'active')

  const list = await api(
    'GET',
    `/admin/campaigns?advertiserId=${advertiser.id}&status=active&limit=5`,
  )
  assert.equal(list.status, 200)
  assert.ok(list.body.items.some((item) => item.id === campaign.id))

  const expiring = await api('GET', '/admin/campaigns/expiring?days=60')
  assert.equal(expiring.status, 200)
  assert.ok(Array.isArray(expiring.body.items))

  const badExpiring = await api('GET', '/admin/campaigns/expiring?days=abc')
  assert.equal(badExpiring.status, 422)

  const patched = await api('PATCH', `/admin/campaigns/${campaign.id}`, {
    body: { name: `${NAME} campaign patched`, status: 'paused', version: campaign.version },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.status, 'paused')

  const stale = await api('PATCH', `/admin/campaigns/${campaign.id}`, {
    body: { name: 'stale', version: campaign.version },
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, 'stale_version')

  const extend = await api('POST', `/admin/campaigns/${campaign.id}/extend`, {
    body: { days: 5, version: patched.body.version },
  })
  assert.equal(extend.status, 200, JSON.stringify(extend.body))
  assert.ok(new Date(extend.body.endsAt) > new Date(patched.body.endsAt))

  await query(
    `UPDATE user_sessions SET step_up_until = now() + interval '5 minutes' WHERE user_id = $1`,
    [adminId],
  )
  const reportLink = await api('POST', `/admin/campaigns/${campaign.id}/report-link`, {
    body: { days: 7 },
  })
  assert.equal(reportLink.status, 201)
  assert.match(reportLink.body.path, /^\/api\/ad-reports\//)
  assert.equal(reportLink.body.days, 7)

  // لغو لینک گزارش با ID و بررسی ۴۰۴ پس از ابطال.
  const revokeLink = await api('DELETE', `/admin/campaigns/report-links/${reportLink.body.id}`)
  assert.equal(revokeLink.status, 200, JSON.stringify(revokeLink.body))
  const revokedGet = await api('GET', reportLink.body.path, { cookie: null })
  assert.equal(revokedGet.status, 404)
  await query(`UPDATE user_sessions SET step_up_until = NULL WHERE user_id = $1`, [adminId])

  const duplicate = await api('POST', `/admin/campaigns/${campaign.id}/duplicate`, {
    body: { name: `${NAME} duplicated` },
  })
  assert.equal(duplicate.status, 201, JSON.stringify(duplicate.body))
  created.campaigns.push(duplicate.body.id)
  assert.equal(duplicate.body.status, 'draft')

  const badDates = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.id,
      name: 'bad dates',
      status: 'draft',
      startsAt: new Date(Date.now() + 86_400_000).toISOString(),
      endsAt: new Date().toISOString(),
    },
  })
  assert.equal(badDates.status, 422)

  const missing = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: '999999999',
      name: 'missing advertiser',
      status: 'draft',
      startsAt: new Date().toISOString(),
      endsAt: new Date(Date.now() + 86_400_000).toISOString(),
    },
  })
  assert.equal(missing.status, 422)
})

test('ad lifecycle: availability, create, filter, patch, archive and restore', async () => {
  const advertiser = await createAdvertiser()
  const campaign = await createCampaign(advertiser.id, {
    startsAt: '2031-01-01T00:00:00.000Z',
    endsAt: '2031-02-01T00:00:00.000Z',
  })

  const availability = await api('GET', `/admin/ads/availability?campaignId=${campaign.id}`)
  assert.equal(availability.status, 200)
  assert.equal(availability.body.campaignId, campaign.id)
  assert.ok(availability.body.placements.length > 0)

  const ad = await createAd(campaign.id)
  assert.ok(ad.placements.includes(placementCode))

  const list = await api('GET', `/admin/ads?q=${encodeURIComponent(NAME)}&placement=${placementCode}&limit=5`)
  assert.equal(list.status, 200)
  assert.ok(list.body.items.some((item) => item.id === ad.id))

  const patched = await api('PATCH', `/admin/ads/${ad.id}`, {
    body: { title: `${NAME} ad patched`, priority: 5, isActive: false, version: ad.version },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.title, `${NAME} ad patched`)
  assert.equal(patched.body.priority, 5)
  assert.equal(patched.body.isActive, false)

  const stale = await api('PATCH', `/admin/ads/${ad.id}`, {
    body: { title: 'stale', version: ad.version },
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, 'stale_version')

  const archived = await api('DELETE', `/admin/ads/${ad.id}`)
  assert.equal(archived.status, 200)
  assert.equal(archived.body.ok, true)

  const again = await api('DELETE', `/admin/ads/${ad.id}`)
  assert.equal(again.status, 409)
  assert.equal(again.body.code, 'already_archived')

  const archivedList = await api('GET', '/admin/ads?state=archived&limit=10')
  assert.ok(archivedList.body.items.some((item) => item.id === ad.id))

  const restored = await api('POST', `/admin/ads/${ad.id}/restore`)
  assert.equal(restored.status, 200)
  assert.equal(restored.body.deletedAt, null)
  assert.equal(restored.body.isActive, true)

  const restoreAgain = await api('POST', `/admin/ads/${ad.id}/restore`)
  assert.equal(restoreAgain.status, 409)

  const invalid = await api('POST', '/admin/ads', {
    body: { campaignId: campaign.id, type: 'text-link', placementCodes: [] },
  })
  assert.equal(invalid.status, 422)

  const badCampaign = await api('POST', '/admin/ads', {
    body: {
      campaignId: '999999999',
      type: 'text-link',
      placementCodes: [placementCode],
      isActive: true,
    },
  })
  assert.equal(badCampaign.status, 422)
})

test('placement endpoints report capacity and calendar and update the row', async () => {
  const placements = await api('GET', '/admin/placements')
  assert.equal(placements.status, 200)
  assert.ok(placements.body.some((item) => item.code === placementCode))

  const capacity = await api('GET', '/admin/placements/capacity')
  assert.equal(capacity.status, 200)
  assert.ok(capacity.body.days >= 1)
  assert.ok(capacity.body.placements.some((item) => item.code === placementCode))

  const badRange = await api('GET', '/admin/placements/capacity?to=1999-01-01')
  assert.equal(badRange.status, 422)

  const calendar = await api('GET', '/admin/placements/calendar')
  assert.equal(calendar.status, 200)
  assert.ok(calendar.body.placements.some((item) => item.code === placementCode))

  const invalidFrom = await api('GET', '/admin/placements/calendar?from=not-a-date')
  assert.equal(invalidFrom.status, 422)

  const current = placements.body.find((item) => item.code === placementCode)
  const patched = await api('PATCH', `/admin/placements/${placementCode}`, {
    body: { label: current.label, maxItems: current.maxItems, isActive: true, basePrice: 1200 },
  })
  assert.equal(patched.status, 200)
  assert.equal(patched.body.basePrice, 1200)

  const missing = await api('PATCH', '/admin/placements/not-a-real-code', {
    body: { maxItems: 1 },
  })
  assert.equal(missing.status, 404)
})

test('assignment reports no eligible assignee when the team loses every active member mid-request', async () => {
  const request_ = await submitRequest()
  const team = await query(
    "SELECT id, role, status FROM users WHERE role IN ('admin', 'moderator')",
  )
  const holder = await pool.connect()
  let locked = false
  try {
    await holder.query('BEGIN')
    await holder.query("SELECT pg_advisory_xact_lock(hashtext('ad_request_assignment'))")
    locked = true
    const pending = api('POST', `/admin/ad-requests/${request_.id}/assign-fair`, {
      body: { version: request_.version },
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    await query("UPDATE users SET role = 'member' WHERE role IN ('admin', 'moderator')")
    await holder.query('COMMIT')
    locked = false
    const response = await pending
    assert.equal(response.status, 409, JSON.stringify(response.body))
    assert.equal(response.body.code, 'no_eligible_assignee')
  } finally {
    if (locked) await holder.query('ROLLBACK')
    holder.release()
    for (const row of team.rows) {
      await query('UPDATE users SET role = $1, status = $2 WHERE id = $3', [
        row.role,
        row.status,
        row.id,
      ])
    }
  }
})

test('ad request queue filters, cursor pages, conflicts, meta and fair assignment', async () => {
  const first = await submitRequest()
  await submitRequest()

  const queue = await api('GET', '/admin/ad-requests?sort=newest&limit=1&mode=cursor')
  assert.equal(queue.status, 200)
  assert.ok(queue.body.summary.pending >= 1)
  assert.ok(queue.body.nextCursor)

  const cursorPage = await api(
    'GET',
    `/admin/ad-requests?sort=newest&limit=1&mode=cursor&cursor=${encodeURIComponent(queue.body.nextCursor)}`,
  )
  assert.equal(cursorPage.status, 200)
  assert.ok(!cursorPage.body.items.some((item) => item.id === queue.body.items[0].id))

  const filtered = await api(
    'GET',
    `/admin/ad-requests?q=${encodeURIComponent(runId)}&status=pending&assigned=unassigned&duplicates=exclude&overdue=only`,
  )
  assert.equal(filtered.status, 200)
  assert.ok(Array.isArray(filtered.body.items))

  const conflicts = await api('GET', `/admin/ad-requests/${first.id}/conflicts?days=10`)
  assert.equal(conflicts.status, 200)
  assert.ok('full' in conflicts.body)

  const meta = await api('PATCH', `/admin/ad-requests/${first.id}/meta`, {
    body: { assignedTo: moderatorId, internalNote: 'در حال بررسی', version: first.version },
  })
  assert.equal(meta.status, 200, JSON.stringify(meta.body))
  assert.equal(meta.body.assignedTo, moderatorId)

  const mine = await api('GET', '/admin/ad-requests?assigned=me', { cookie: moderatorCookie })
  assert.equal(mine.status, 200)

  const fair = await api('POST', `/admin/ad-requests/${first.id}/assign-fair`, {
    body: { version: meta.body.version },
  })
  assert.equal(fair.status, 200, JSON.stringify(fair.body))

  const content = await api('PATCH', `/admin/ad-requests/${first.id}/content`, {
    body: {
      advertiserName: `${NAME} edited`,
      contactName: 'ویرایش تماس',
      contactEmail: `edited-${runId}@example.test`,
      placementCode,
      type: 'text-link',
      title: `${NAME} edited request`,
      description: 'شرح ویرایش‌شده',
      sponsor: NAME,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: `https://example.test/${runId}/edited`,
      version: fair.body.version,
    },
  })
  assert.equal(content.status, 200, JSON.stringify(content.body))
  assert.equal(content.body.advertiserName, `${NAME} edited`)

  const needsInfo = await api('POST', `/admin/ad-requests/${first.id}/needs-info`, {
    body: { note: 'لطفاً تصویر بنر را بفرستید' },
  })
  assert.equal(needsInfo.status, 200, JSON.stringify(needsInfo.body))
  assert.equal(needsInfo.body.status, 'needs_info')

  const reject = await api('POST', `/admin/ad-requests/${first.id}/reject`, {
    body: { note: 'ناقص است', reason: 'incomplete' },
  })
  assert.equal(reject.status, 200)
  assert.equal(reject.body.status, 'rejected')

  const already = await api('POST', `/admin/ad-requests/${first.id}/approve`, { body: {} })
  assert.equal(already.status, 409)
  assert.equal(already.body.code, 'already_reviewed')
})

test('approving and bulk actions publish a campaign and record the outcome', async () => {
  const request = await submitRequest()
  const approved = await api('POST', `/admin/ad-requests/${request.id}/approve`, {
    body: {
      durationDays: 15,
      agreedAmount: 2500,
      startsAt: '2030-01-01T00:00:00.000Z',
    },
  })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))
  assert.equal(approved.body.status, 'approved')
  assert.ok(approved.body.campaignId)
  created.campaigns.push(String(approved.body.campaignId))

  const conflicts = await api('GET', `/admin/ad-requests/${request.id}/conflicts`)
  assert.equal(conflicts.status, 200)

  const bulkRequest = await submitRequest({
    contactEmail: null,
    contactName: 'فقط تلفن',
    contactPhone: '+46 70 123 4567',
  })
  const bulk = await api('POST', '/admin/ad-requests/bulk', {
    body: { ids: [bulkRequest.id], action: 'reject', note: 'تکراری', reason: 'duplicate' },
  })
  assert.equal(bulk.status, 200)
  assert.equal(bulk.body.succeeded, 1)
  assert.equal(bulk.body.failed, 0)

  const failedBulk = await api('POST', '/admin/ad-requests/bulk', {
    body: { ids: [request.id, '999999999'], action: 'needs_info', note: 'دوباره' },
  })
  assert.equal(failedBulk.status, 200)
  assert.equal(failedBulk.body.failed, 2)
})

test('business directory supports options, create, filter, patch, publish and delete', async () => {
  const options = await api('GET', '/admin/business-options')
  assert.equal(options.status, 200)
  assert.ok(options.body.categories.length)
  assert.ok(options.body.cities.length)

  const createdBusiness = await api('POST', '/admin/businesses', {
    body: {
      name: `${NAME} business`,
      slug: '',
      categoryId: businessCategoryId,
      cityId: locationId,
      tagline: 'تگ‌لاین آزمون',
      description: 'توضیح کسب‌وکار آزمون',
      contactEmail: `biz-${runId}@example.test`,
      contactPhone: '+46 8 123 456',
      websiteUrl: 'https://example.test/business',
      logoUrl: null,
      isPublished: false,
    },
  })
  assert.equal(createdBusiness.status, 201, JSON.stringify(createdBusiness.body))
  created.businesses.push(createdBusiness.body.id)
  assert.match(createdBusiness.body.slug, new RegExp(`coverage-${runId}`))

  const list = await api('GET', `/admin/businesses?q=${runId}&state=draft`)
  assert.equal(list.status, 200)
  assert.ok(list.body.items.some((item) => item.id === createdBusiness.body.id))

  const published = await api('PATCH', `/admin/businesses/${createdBusiness.body.id}/publish`, {
    body: { isPublished: true },
  })
  assert.equal(published.status, 200)
  assert.equal(published.body.isPublished, true)
  assert.ok(published.body.publishedAt)

  const patched = await api('PATCH', `/admin/businesses/${createdBusiness.body.id}`, {
    body: { tagline: 'تگ‌لاین تازه', slug: `${NAME.toLowerCase().replaceAll(' ', '-')}-renamed` },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.equal(patched.body.tagline, 'تگ‌لاین تازه')

  const clearedSlug = await api('PATCH', `/admin/businesses/${createdBusiness.body.id}`, {
    body: { slug: '' },
  })
  assert.equal(clearedSlug.status, 200, JSON.stringify(clearedSlug.body))
  assert.match(clearedSlug.body.slug, /^[a-z0-9]+(-[a-z0-9]+)*$/)

  const withLogo = await api('PATCH', `/admin/businesses/${createdBusiness.body.id}`, {
    body: { logoUrl: 'https://cdn.example.test/logo.png' },
  })
  assert.equal(withLogo.status, 200, JSON.stringify(withLogo.body))
  assert.equal(withLogo.body.logoUrl, 'https://cdn.example.test/logo.png')

  const removed = await api('DELETE', `/admin/businesses/${createdBusiness.body.id}`)
  assert.equal(removed.status, 200)
  const removedAgain = await api('DELETE', `/admin/businesses/${createdBusiness.body.id}`)
  assert.equal(removedAgain.status, 404)

  // هر تغییر کسب‌وکار (ساخت/ویرایش/انتشار/حذف) در audit ثبت می‌شود.
  const { rows: auditRows } = await query(
    `SELECT action FROM admin_audit_log WHERE entity_type = 'business' AND entity_id = $1`,
    [String(createdBusiness.body.id)],
  )
  const actions = new Set(auditRows.map((row) => row.action))
  for (const action of ['business.create', 'business.update', 'business.publish', 'business.delete']) {
    assert.ok(actions.has(action), `${action} -> ${[...actions].join(',')}`)
  }
})

test('global search, team list, audit and outbox endpoints answer with real rows', async () => {
  const short = await api('GET', '/admin/search?q=a')
  assert.equal(short.status, 200)
  assert.deepEqual(short.body.results, [])

  const search = await api('GET', `/admin/search?q=${encodeURIComponent(runId)}`)
  assert.equal(search.status, 200)
  assert.ok(Array.isArray(search.body.results))

  const team = await api('GET', '/admin/team?limit=50')
  assert.equal(team.status, 200)
  assert.ok(team.body.items.some((item) => item.id === adminId))

  const audit = await api('GET', '/admin/audit?limit=5&entityType=ad&mode=cursor')
  assert.equal(audit.status, 200)
  assert.ok(Array.isArray(audit.body.items))

  const notifications = await api('GET', '/admin/notifications?limit=5')
  assert.equal(notifications.status, 200)
  assert.ok(Array.isArray(notifications.body.items))
  assert.ok(notifications.body.delivery.transport)

  const gaps = await api('GET', '/admin/search-gaps?days=7&limit=5')
  assert.equal(gaps.status, 200)

  const report = await api('GET', '/admin/reports/ads')
  assert.equal(report.status, 200)
  assert.ok(report.body.totals)
  assert.ok(Array.isArray(report.body.series))

  const badReport = await api('GET', '/admin/reports/ads?from=2026-02-01&to=2026-01-01')
  assert.equal(badReport.status, 422)

  const invalidCalendarDate = await api('GET', '/admin/reports/ads?from=2026-99-99&to=2026-01-01')
  assert.equal(invalidCalendarDate.status, 422)
})

test('step-up protected team changes and CSV export refuse without a fresh session', async () => {
  const denied = await api('GET', '/admin/reports/ads/export.csv')
  assert.equal(denied.status, 403)
  assert.equal(denied.body.code, 'step_up_required')

  // پنجره تأیید مجدد فقط برای همین تست باز می‌شود؛ رفتار API تغییر نمی‌کند.
  const session = await query(
    `SELECT id FROM user_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [adminId],
  )
  await query(
    `UPDATE user_sessions SET step_up_until = now() + interval '5 minutes' WHERE id = $1`,
    [session.rows[0].id],
  )

  const csv = await api('GET', '/admin/reports/ads/export.csv')
  assert.equal(csv.status, 200)
  assert.match(csv.headers['content-type'], /text\/csv/)
  assert.match(csv.text, /^﻿"day","impressions","clicks","ctr"/)

  const noChange = await api('PATCH', `/admin/team/${moderatorId}`, {
    body: { version: 1 },
  })
  assert.equal(noChange.status, 422)

  const selfLockout = await api('PATCH', `/admin/team/${adminId}`, {
    body: { status: 'suspended', version: 1 },
  })
  assert.equal(selfLockout.status, 409)
  assert.equal(selfLockout.body.code, 'self_lockout')

  // تنزل خود به نقش کارمندی دیگر هم دسترسی admin را می‌گیرد.
  const selfDemote = await api('PATCH', `/admin/team/${adminId}`, {
    body: { role: 'moderator', version: 1 },
  })
  assert.equal(selfDemote.status, 409)
  assert.equal(selfDemote.body.code, 'self_lockout')

  const promoted = await api('PATCH', `/admin/team/${moderatorId}`, {
    body: { role: 'finance', version: 1 },
  })
  assert.equal(promoted.status, 200, JSON.stringify(promoted.body))
  assert.equal(promoted.body.role, 'finance')

  const conflict = await api('PATCH', `/admin/team/${moderatorId}`, {
    body: { role: 'moderator', version: 1 },
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.code, 'stale_version')

  const suspended = await api('PATCH', `/admin/team/${moderatorId}`, {
    body: { status: 'suspended', version: promoted.body.version },
  })
  assert.equal(suspended.status, 200, JSON.stringify(suspended.body))
  assert.equal(suspended.body.status, 'suspended')
})

test('campaign duplicate copies creatives and campaign/request filters reject bad input', async () => {
  const advertiser = await createAdvertiser()
  const campaign = await createCampaign(advertiser.id, {
    startsAt: '2032-01-01T00:00:00.000Z',
    endsAt: '2032-02-01T00:00:00.000Z',
  })
  const ad = await createAd(campaign.id)

  const duplicate = await api('POST', `/admin/campaigns/${campaign.id}/duplicate`, {
    body: { name: `${NAME} copy with creatives` },
  })
  assert.equal(duplicate.status, 201, JSON.stringify(duplicate.body))
  created.campaigns.push(duplicate.body.id)
  const copied = await query(
    'SELECT count(*)::int AS n FROM ad_creatives WHERE campaign_id = $1 AND deleted_at IS NULL',
    [duplicate.body.id],
  )
  assert.equal(copied.rows[0].n, 1)

  const badPatch = await api('PATCH', `/admin/campaigns/${campaign.id}`, {
    body: {
      startsAt: new Date(Date.now() + 86_400_000).toISOString(),
      endsAt: new Date().toISOString(),
      version: campaign.version,
    },
  })
  assert.equal(badPatch.status, 422)

  const missingExtend = await api('POST', '/admin/campaigns/999999999/extend', {
    body: { days: 1, version: 1 },
  })
  assert.equal(missingExtend.status, 404)

  const staleExtend = await api('POST', `/admin/campaigns/${campaign.id}/extend`, {
    body: { days: 1, version: 999 },
  })
  assert.equal(staleExtend.status, 409)

  const duplicateBadDates = await api('POST', `/admin/campaigns/${campaign.id}/duplicate`, {
    body: {
      startsAt: new Date(Date.now() + 86_400_000).toISOString(),
      endsAt: new Date().toISOString(),
    },
  })
  assert.equal(duplicateBadDates.status, 422)

  const byDuplicates = await api('GET', '/admin/ad-requests?duplicates=only&overdue=only&sort=newest')
  assert.equal(byDuplicates.status, 200)
  assert.ok(Array.isArray(byDuplicates.body.items))

  const excluded = await api('GET', '/admin/ad-requests?duplicates=exclude&sort=oldest')
  assert.equal(excluded.status, 200)

  const assignees = await api('GET', '/admin/ad-requests/assignees')
  assert.equal(assignees.status, 200)
  assert.ok(Array.isArray(assignees.body.items))

  const request = await submitRequest({ title: `${NAME} assignable ${runId}` })
  const fair = await api('POST', `/admin/ad-requests/${request.id}/assign-fair`, {
    body: { version: request.version },
  })
  assert.equal(fair.status, 200, JSON.stringify(fair.body))
  assert.ok(fair.body.assignedTo)

  const badFilter = await api('GET', '/admin/deeply-unknown-route')
  assert.equal(badFilter.status, 404)
  assert.ok(ad.id)
})

test('bulk approve/needs-info, business filters and news queue filters execute their branches', async () => {
  const approvable = await submitRequest({ title: `${NAME} bulk approve ${runId}` })
  const approved = await api('POST', '/admin/ad-requests/bulk', {
    body: { ids: [approvable.id], action: 'approve', durationDays: 7 },
  })
  assert.equal(approved.status, 200)
  assert.ok(Array.isArray(approved.body.results))
  assert.equal(approved.body.results.length, 1)

  const asking = await submitRequest({ title: `${NAME} bulk needs info ${runId}` })
  // همان قاعدهٔ مسیر تکی: درخواست اطلاعات بدون توضیح برای آگهی‌دهنده ارسال نمی‌شود.
  const noNote = await api('POST', '/admin/ad-requests/bulk', {
    body: { ids: [asking.id], action: 'needs_info' },
  })
  assert.equal(noNote.status, 422, JSON.stringify(noNote.body))

  const needsInfo = await api('POST', '/admin/ad-requests/bulk', {
    body: { ids: [asking.id], action: 'needs_info', note: 'اطلاعات بیشتر بفرستید' },
  })
  assert.equal(needsInfo.status, 200)
  assert.equal(needsInfo.body.succeeded, 1)

  const firstBusiness = await api('POST', '/admin/businesses', {
    body: {
      name: `${NAME} first business`,
      slug: '',
      categoryId: businessCategoryId,
      cityId: locationId,
      description: 'کسب‌وکار اول برای آزمون تداخل اسلاگ',
      contactEmail: `biz-first-${runId}@example.test`,
      contactPhone: '+46 8 111 222',
      websiteUrl: 'https://example.test/first',
      logoUrl: null,
      isPublished: false,
    },
  })
  assert.equal(firstBusiness.status, 201, JSON.stringify(firstBusiness.body))
  created.businesses.push(firstBusiness.body.id)

  const secondBusiness = await api('POST', '/admin/businesses', {
    body: {
      name: `${NAME} first business`,
      slug: '',
      categoryId: businessCategoryId,
      cityId: locationId,
      description: 'کسب‌وکار دوم با همان نام برای اسلاگ یکتا',
      contactEmail: `biz-second-${runId}@example.test`,
      contactPhone: '+46 8 333 444',
      websiteUrl: 'https://example.test/second',
      logoUrl: null,
      isPublished: false,
    },
  })
  assert.equal(secondBusiness.status, 201, JSON.stringify(secondBusiness.body))
  created.businesses.push(secondBusiness.body.id)
  assert.notEqual(secondBusiness.body.slug, firstBusiness.body.slug)

  const collision = await api('PATCH', `/admin/businesses/${secondBusiness.body.id}`, {
    body: { slug: firstBusiness.body.slug },
  })
  assert.equal(collision.status, 422)
  assert.ok(collision.body.fields.slug)

  const categorySlug = await query(
    'SELECT slug FROM business_categories WHERE id = $1',
    [businessCategoryId],
  )
  const filtered = await api(
    'GET',
    `/admin/businesses?category=${categorySlug.rows[0].slug}&state=published`,
  )
  assert.equal(filtered.status, 200)
  assert.ok(Array.isArray(filtered.body.items))

  const newsQueue = await api(
    'GET',
    `/admin/news?q=${runId}&swedish=yes&status=draft&category=news`,
  )
  assert.equal(newsQueue.status, 200)
  assert.ok(Array.isArray(newsQueue.body.items))

  const newsWithoutSwedish = await api('GET', '/admin/news?swedish=no&limit=2')
  assert.equal(newsWithoutSwedish.status, 200)

  const reportByCampaign = await api(
    'GET',
    `/admin/reports/ads?campaignId=${created.campaigns[0]}`,
  )
  assert.equal(reportByCampaign.status, 200)
  assert.ok(reportByCampaign.body.totals)

  const badPlacement = await api('POST', '/api/ad-requests', {
    cookie: null,
    origin: ORIGIN,
    body: {
      advertiserName: `${NAME} bad placement`,
      contactName: 'آزمون جایگاه',
      contactEmail: `req-bad-${runId}@example.test`,
      placementCode: 'not-a-real-placement',
      type: 'text-link',
      title: `${NAME} bad placement ${runId}`,
      targetUrl: `https://example.test/${runId}`,
    },
  })
  assert.equal(badPlacement.status, 422)
  assert.ok(badPlacement.body.fields.placementCode)
})

test('management filters and PATCH fallbacks cover every documented variant', async () => {
  const advertiser = await createAdvertiser()
  const campaign = await createCampaign(advertiser.id, {
    startsAt: '2033-01-01T00:00:00.000Z',
    endsAt: '2033-02-01T00:00:00.000Z',
  })
  const ad = await createAd(campaign.id, {
    description: 'توضیح کامل برای آزمون وصله',
    imageWidth: 100,
    imageHeight: 100,
    ctaLabel: 'بیشتر',
  })

  const fullPatch = await api('PATCH', `/admin/ads/${ad.id}`, {
    body: {
      type: 'text-link',
      title: `${NAME} ad patched`,
      description: 'توضیح تازه',
      sponsor: `${NAME} sponsor`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: `https://example.test/${runId}/patched`,
      ctaLabel: 'متن دکمه',
      priority: 2,
      isActive: true,
      placementCodes: [placementCode],
      version: ad.version,
    },
  })
  assert.equal(fullPatch.status, 200, JSON.stringify(fullPatch.body))
  assert.equal(fullPatch.body.title, `${NAME} ad patched`)

  const minimalPatch = await api('PATCH', `/admin/ads/${ad.id}`, {
    body: { version: fullPatch.body.version },
  })
  assert.equal(minimalPatch.status, 200, JSON.stringify(minimalPatch.body))

  const badVersion = await api('PATCH', `/admin/ads/${ad.id}`, {
    body: { title: 'stale', version: 1 },
  })
  assert.equal(badVersion.status, 409)

  const campaignBudget = await api('PATCH', `/admin/campaigns/${campaign.id}`, {
    body: { budgetTotal: 1234, version: campaign.version },
  })
  assert.equal(campaignBudget.status, 200, JSON.stringify(campaignBudget.body))
  assert.equal(campaignBudget.body.budgetTotal, 1234)

  const campaignMinimal = await api('PATCH', `/admin/campaigns/${campaign.id}`, {
    body: { version: campaignBudget.body.version },
  })
  assert.equal(campaignMinimal.status, 200)

  const adFilters = [
    '/admin/ads?state=live',
    '/admin/ads?state=archived',
    `/admin/ads?q=${runId}`,
    `/admin/ads?campaignId=${campaign.id}`,
    '/admin/ads?type=text-link',
    '/admin/ads?limit=5&mode=offset',
  ]
  for (const url of adFilters) {
    const response = await api('GET', url)
    assert.equal(response.status, 200, url)
    assert.ok(Array.isArray(response.body.items), url)
  }

  const listingFilters = [
    '/admin/listings?kind=classified&status=pending_review',
    '/admin/listings?kind=job&status=active',
    '/admin/listings?duplicates=only',
    '/admin/listings?duplicates=exclude',
    '/admin/listings?overdue=only',
    '/admin/listings?sort=oldest&limit=5',
    `/admin/listings?q=${runId}`,
  ]
  for (const url of listingFilters) {
    const response = await api('GET', url)
    assert.equal(response.status, 200, url)
    assert.ok(Array.isArray(response.body.items), url)
  }

  const reportFilters = [
    '/admin/content-reports?status=open',
    '/admin/content-reports?status=resolved',
    '/admin/content-reports?kind=job',
    '/admin/content-reports?kind=classified',
    '/admin/content-reports?assigned=unassigned',
    '/admin/content-reports?overdue=only',
    `/admin/content-reports?q=${runId}`,
  ]
  for (const url of reportFilters) {
    const response = await api('GET', url)
    assert.equal(response.status, 200, url)
  }

  const auditFilters = [
    '/admin/audit?entityType=ad',
    '/admin/audit?entityType=campaign',
    '/admin/audit?action=ad.create',
    '/admin/audit?actorId=' + adminId,
    '/admin/audit?mode=offset&limit=2',
  ]
  for (const url of auditFilters) {
    const response = await api('GET', url)
    assert.equal(response.status, 200, url)
  }

  const businessFilters = [
    `/admin/businesses?q=${runId}`,
    '/admin/businesses?state=published',
    '/admin/businesses?state=draft',
    `/admin/businesses?category=${encodeURIComponent('restaurant')}`,
  ]
  for (const url of businessFilters) {
    const response = await api('GET', url)
    assert.equal(response.status, 200, url)
  }

  const newsFilters = [
    `/admin/news?q=${runId}`,
    '/admin/news?swedish=yes',
    '/admin/news?swedish=no',
    '/admin/news?status=published',
    '/admin/news?status=draft',
    '/admin/news?category=news',
  ]
  for (const url of newsFilters) {
    const response = await api('GET', url)
    assert.equal(response.status, 200, url)
  }

  const jobFilters = [
    `/admin/jobs?q=${runId}`,
    '/admin/jobs?status=active',
    '/admin/jobs?status=pending_review',
    '/admin/jobs?category=it',
    '/admin/jobs?city=stockholm',
  ]
  for (const url of jobFilters) {
    const response = await api('GET', url)
    assert.equal(response.status, 200, url)
  }

  const classifiedFilters = [
    `/admin/classifieds?q=${runId}`,
    '/admin/classifieds?status=active',
    '/admin/classifieds?status=pending_review',
    '/admin/classifieds?category=housing',
    '/admin/classifieds?city=stockholm',
  ]
  for (const url of classifiedFilters) {
    const response = await api('GET', url)
    assert.equal(response.status, 200, url)
  }

  const badPlacementDate = await api('GET', '/admin/placements/calendar?from=not-a-date')
  assert.equal(badPlacementDate.status, 422)
  const longWindow = await api('GET', '/admin/placements/calendar?from=2026-01-01&to=2026-12-31')
  assert.equal(longWindow.status, 422)

  const badPlacementCode = await api('PATCH', '/admin/placements/not-a-code', {
    body: { basePrice: 10 },
  })
  assert.equal(badPlacementCode.status, 404)

  const badCampaignDates = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.id,
      name: `${NAME} bad dates`,
      status: 'draft',
      startsAt: new Date(Date.now() + 86_400_000).toISOString(),
      endsAt: new Date().toISOString(),
      budgetTotal: null,
    },
  })
  assert.equal(badCampaignDates.status, 422, JSON.stringify(badCampaignDates.body))
  assert.equal(badCampaignDates.body.code, 'validation_failed')
  assert.ok(badCampaignDates.body.fields.endsAt)

  // پرکردن ظرفیت واگذاری: ۱۰ درخواست باز برای همین مدیر، سپس درخواست تازه.
  const capacityMarker = `cap-${runId}`
  const candidates = await query(
    "SELECT id FROM users WHERE status = 'active' AND role IN ('admin', 'moderator')",
  )
  for (const candidate of candidates.rows) {
    for (let index = 0; index < 10; index += 1) {
      await query(
        `INSERT INTO ad_requests (advertiser_name, contact_name, contact_email, assigned_to, status)
         VALUES ($1, 'ظرفیت', 'cap@example.test', $2, 'pending')`,
        [`${capacityMarker}-${candidate.id}-${index}`, candidate.id],
      )
    }
  }
  try {
    const overflow = await submitRequest({ title: `${NAME} capacity ${runId}` })
    const exhausted = await api('POST', `/admin/ad-requests/${overflow.id}/assign-fair`, {
      body: { version: overflow.version },
    })
    assert.equal(exhausted.status, 409)
    assert.equal(exhausted.body.code, 'team_capacity_exhausted')
  } finally {
    await query('DELETE FROM ad_requests WHERE advertiser_name LIKE $1', [`${capacityMarker}-%`])
  }
})

test('empty patch bodies keep every existing value and missing bodies fail validation', async () => {
  const advertiser = await createAdvertiser()
  const campaign = await createCampaign(advertiser.id)
  const ad = await createAd(campaign.id, { isActive: false })
  const targets = [
    { path: `/admin/ads/${ad.id}`, table: 'ad_creatives' },
    { path: `/admin/campaigns/${campaign.id}`, table: 'ad_campaigns' },
  ]
  for (const target of targets) {
    const { rows } = await query(`SELECT version FROM ${target.table} WHERE id = $1`, [
      target.path.split('/').at(-1),
    ])
    const empty = await api('PATCH', target.path, { body: { version: rows[0].version } })
    assert.equal(empty.status, 200, `${target.path}: ${JSON.stringify(empty.body)}`)
    const missing = await api('PATCH', target.path)
    assert.equal(missing.status, 422, `${target.path}: ${JSON.stringify(missing.body)}`)
  }

})

test('simultaneous writes with the same version lose the optimistic race', async () => {
  const advertiser = await createAdvertiser()
  const campaign = await createCampaign(advertiser.id, {
    startsAt: '2034-01-01T00:00:00.000Z',
    endsAt: '2034-02-01T00:00:00.000Z',
  })
  const ad = await createAd(campaign.id)

  const [first, second] = await Promise.all([
    api('PATCH', `/admin/ads/${ad.id}`, { body: { title: 'race one', version: ad.version } }),
    api('PATCH', `/admin/ads/${ad.id}`, { body: { title: 'race two', version: ad.version } }),
  ])
  assert.deepEqual([first.status, second.status].sort(), [200, 409])

  // آپدیت اول را کند می‌کنیم تا هر دو درخواست precheck را روی نسخهٔ قدیمی
  // ببینند و درخواست دوم واقعاً به UPDATE با rowCount صفر برسد.
  await query(
    `CREATE OR REPLACE FUNCTION slow_campaign_update() RETURNS trigger AS $$
       BEGIN PERFORM pg_sleep(0.4); RETURN NEW; END;
     $$ LANGUAGE plpgsql`,
  )
  await query(
    'CREATE TRIGGER slow_campaign_update BEFORE UPDATE ON ad_campaigns FOR EACH ROW EXECUTE FUNCTION slow_campaign_update()',
  )
  try {
    const [campaignFirst, campaignSecond] = await Promise.all([
      api('PATCH', `/admin/campaigns/${campaign.id}`, {
        body: { name: 'race one', version: campaign.version },
      }),
      api('PATCH', `/admin/campaigns/${campaign.id}`, {
        body: { name: 'race two', version: campaign.version },
      }),
    ])
    assert.deepEqual([campaignFirst.status, campaignSecond.status].sort(), [200, 409])
  } finally {
    await query('DROP TRIGGER IF EXISTS slow_campaign_update ON ad_campaigns')
    await query('DROP FUNCTION IF EXISTS slow_campaign_update()')
  }

  const extendCampaign = await createCampaign(advertiser.id, {
    startsAt: '2035-01-01T00:00:00.000Z',
    endsAt: '2035-02-01T00:00:00.000Z',
  })
  await query(
    `CREATE OR REPLACE FUNCTION slow_campaign_extend() RETURNS trigger AS $$
       BEGIN PERFORM pg_sleep(0.4); RETURN NEW; END;
     $$ LANGUAGE plpgsql`,
  )
  await query(
    'CREATE TRIGGER slow_campaign_extend BEFORE UPDATE ON ad_campaigns FOR EACH ROW EXECUTE FUNCTION slow_campaign_extend()',
  )
  try {
    const [extendFirst, extendSecond] = await Promise.all([
      api('POST', `/admin/campaigns/${extendCampaign.id}/extend`, {
        body: { days: 1, version: extendCampaign.version },
      }),
      api('POST', `/admin/campaigns/${extendCampaign.id}/extend`, {
        body: { days: 2, version: extendCampaign.version },
      }),
    ])
    assert.deepEqual([extendFirst.status, extendSecond.status].sort(), [200, 409])
  } finally {
    await query('DROP TRIGGER IF EXISTS slow_campaign_extend ON ad_campaigns')
    await query('DROP FUNCTION IF EXISTS slow_campaign_extend()')
  }

  const teamRow = await query('SELECT version FROM users WHERE id = $1', [moderatorId])
  const adminSession = await query(
    `SELECT id FROM user_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [adminId],
  )
  await query(
    `UPDATE user_sessions SET step_up_until = now() + interval '5 minutes' WHERE id = $1`,
    [adminSession.rows[0].id],
  )
  const [teamFirst, teamSecond] = await Promise.all([
    api('PATCH', `/admin/team/${moderatorId}`, {
      body: { role: 'moderator', status: 'active', version: teamRow.rows[0].version },
    }),
    api('PATCH', `/admin/team/${moderatorId}`, {
      body: { role: 'moderator', status: 'active', version: teamRow.rows[0].version },
    }),
  ])
  assert.deepEqual([teamFirst.status, teamSecond.status].sort(), [200, 409])
})

test('reports endpoint rejects non-existent calendar rollover dates like 2026-02-31 with 422', async () => {
  const res = await api('GET', '/admin/reports/ads?from=2026-02-31&to=2026-03-05')
  assert.equal(res.status, 422)
  assert.equal(res.body.code, 'validation_failed')
})
