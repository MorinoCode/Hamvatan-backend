import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// مسیرهای مدیریتی که آزمون دامنه‌ای جداگانه نداشتند: خطاهای ظرفیت/وضعیت،
// جایگزینی کریتیو، صف انتظار، گزارش تخلف، تیم و صندوق اعلان. هر ادعا روی
// پاسخ واقعی API یا ردیف دیتابیس است.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `edge-admin-${runId}@example.test`
const MOD_EMAIL = `edge-mod-${runId}@example.test`
const PASSWORD = 'EdgeAdmin1234'

let app
let adminCookie
let adminId
let moderatorId
let fullPlacementCode
let incompatiblePlacementCode
let categoryId
let cityId
const advertisers = []
const campaigns = []
const creatives = []
const requests = []
const companies = []
const reports = []

async function api(method, url, { body, cookie = adminCookie, origin = ORIGIN } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      ...(origin ? { origin } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.210',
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

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function signup(email, name) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.211',
    payload: { displayName: name, email, password: PASSWORD },
  })
  assert.equal(response.statusCode, 201, response.body)
  return { cookie: cookieOf(response), id: response.json().user?.id }
}

async function insertRequest({ placementCode = fullPlacementCode, type = 'text_link', title = `edge ${runId}`, status = 'pending', contactEmail = `edge-req-${runId}@example.test` } = {}) {
  const { rows } = await query(
    `INSERT INTO ad_requests
       (advertiser_name, contact_name, contact_email, placement_code, type, title, public_token, status)
     VALUES ($1, $2, $3, $4, $5::creative_type, $6, $7, $8)
     RETURNING id, version`,
    [`${runId} brand`, 'Edge Contact', contactEmail, placementCode, type, title, randomUUID(), status],
  )
  requests.push(String(rows[0].id))
  return { id: String(rows[0].id), version: Number(rows[0].version) }
}

async function createAdvertiserAndCampaign({ startsAt, endsAt } = {}) {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: {
      name: `${runId} advertiser edge`,
      contactEmail: `adv-edge-${runId}@example.test`,
      websiteUrl: null,
    },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  advertisers.push(advertiser.body.id)

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `${runId} edge campaign`,
      status: 'active',
      startsAt: startsAt ?? new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: endsAt ?? new Date(Date.now() + 10 * 86_400_000).toISOString(),
      budgetTotal: 1000,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  campaigns.push(campaign.body.id)
  return { advertiser: advertiser.body, campaign: campaign.body }
}

async function createAd(campaignId, overrides = {}) {
  const response = await api('POST', '/admin/ads', {
    body: {
      campaignId,
      type: 'text-link',
      title: `${runId} edge ad`,
      targetUrl: `https://example.test/${runId}`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      priority: 0,
      placementCodes: [fullPlacementCode],
      isActive: true,
      ...overrides,
    },
  })
  if (response.status === 201) creatives.push(response.body.id)
  return response
}

before(async () => {
  app = await buildApp({ logger: false })
  const admin = await signup(EMAIL, 'مدیر لبه')
  adminCookie = admin.cookie
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  const mod = await query('SELECT id FROM users WHERE email = $1', [EMAIL])
  adminId = String(mod.rows[0].id)
  const moderator = await signup(MOD_EMAIL, 'ناظر لبه')
  moderatorId = '0'
  await query("UPDATE users SET role = 'moderator' WHERE email = $1", [MOD_EMAIL])
  const moderatorRow = await query('SELECT id FROM users WHERE email = $1', [MOD_EMAIL])
  moderatorId = String(moderatorRow.rows[0].id)
  assert.ok(moderator.cookie)

  const session = await query(
    `SELECT id FROM user_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [adminId],
  )
  await query(
    `UPDATE user_sessions SET step_up_until = now() + interval '10 minutes' WHERE id = $1`,
    [session.rows[0].id],
  )

  fullPlacementCode = `edge-full-${runId}`
  incompatiblePlacementCode = `edge-banner-${runId}`
  await query(
    `INSERT INTO ad_placements (code, label_fa, max_items, is_active, allowed_types)
     VALUES ($1, 'جایگاه لبه', 1, true, ARRAY['text_link']::creative_type[]),
            ($2, 'جایگاه ناسازگار لبه', 1, true, ARRAY['banner']::creative_type[])`,
    [fullPlacementCode, incompatiblePlacementCode],
  )
  categoryId = String((await query('SELECT id FROM business_categories WHERE is_active ORDER BY id LIMIT 1')).rows[0].id)
  cityId = String((await query('SELECT id FROM locations WHERE is_active ORDER BY id LIMIT 1')).rows[0].id)
})

after(async () => {
  // audit حذف نمی‌شود تا زنجیره hash نشکند.
  if (requests.length) await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [requests])
  if (creatives.length) await query('DELETE FROM ad_creatives WHERE id = ANY($1::bigint[])', [creatives])
  if (campaigns.length) await query('DELETE FROM ad_campaigns WHERE id = ANY($1::bigint[])', [campaigns])
  if (advertisers.length) await query('DELETE FROM advertisers WHERE id = ANY($1::bigint[])', [advertisers])
  if (companies.length) await query('DELETE FROM companies WHERE id = ANY($1::bigint[])', [companies])
  if (reports.length) await query('DELETE FROM content_reports WHERE id = ANY($1::bigint[])', [reports])
  await query('DELETE FROM ad_placements WHERE code = ANY($1)', [[fullPlacementCode, incompatiblePlacementCode]])
  await query('DELETE FROM users WHERE email = ANY($1)', [[EMAIL, MOD_EMAIL]])
  await app.close()
  await closePool()
})

test('ads list accepts every state filter and availability rejects bad campaigns', async () => {
  for (const state of ['live', 'scheduled', 'ended', 'inactive', 'paused', 'draft', 'archived']) {
    const response = await api('GET', `/admin/ads?state=${state}&limit=5`)
    assert.equal(response.status, 200, state)
    assert.ok(Array.isArray(response.body.items))
  }

  const noCampaign = await api('GET', '/admin/ads/availability')
  assert.equal(noCampaign.status, 422)
  assert.ok(noCampaign.body.fields.campaignId)

  const badCampaign = await api('GET', '/admin/ads/availability?campaignId=abc')
  assert.equal(badCampaign.status, 422)

  const missingCampaign = await api('GET', '/admin/ads/availability?campaignId=999999999')
  assert.equal(missingCampaign.status, 404)
})

test('ad creation queues when the placement is full and rejects unknown placements', async () => {
  const { campaign } = await createAdvertiserAndCampaign()
  const first = await createAd(campaign.id)
  assert.equal(first.status, 201, JSON.stringify(first.body))
  assert.equal(first.body.isActive, true)

  const blocked = await createAd(campaign.id, { title: `${runId} blocked ad` })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.code, 'placement_full')

  const queued = await createAd(campaign.id, { title: `${runId} queued ad`, queue: true })
  assert.equal(queued.status, 201, JSON.stringify(queued.body))
  assert.ok(queued.body.waitlistedPlacements.includes(fullPlacementCode))

  const unknown = await createAd(campaign.id, { placementCodes: ['not-a-real-placement'] })
  assert.equal(unknown.status, 422)
  assert.ok(unknown.body.fields.placementCodes)

  const archived = await api('DELETE', `/admin/ads/${first.body.id}`)
  assert.equal(archived.status, 200)
  const patchArchived = await api('PATCH', `/admin/ads/${first.body.id}`, {
    body: { title: 'archived edit', version: first.body.version },
  })
  assert.equal(patchArchived.status, 409)
  assert.equal(patchArchived.body.code, 'ad_archived')
})

test('approve request rejects incomplete, inactive, incompatible and full placements', async () => {
  const incomplete = await insertRequest({ placementCode: null, type: null })
  const incompleteResult = await api('POST', `/admin/ad-requests/${incomplete.id}/approve`, { body: {} })
  assert.equal(incompleteResult.status, 422)
  assert.equal(incompleteResult.body.code, 'request_incomplete')

  const inactive = await insertRequest()
  await query('UPDATE ad_placements SET is_active = false WHERE code = $1', [fullPlacementCode])
  try {
    const inactiveResult = await api('POST', `/admin/ad-requests/${inactive.id}/approve`, { body: {} })
    assert.equal(inactiveResult.status, 409)
    assert.equal(inactiveResult.body.code, 'placement_inactive')
  } finally {
    await query('UPDATE ad_placements SET is_active = true WHERE code = $1', [fullPlacementCode])
  }

  if (incompatiblePlacementCode) {
    const incompatible = await insertRequest({ placementCode: incompatiblePlacementCode, type: 'text_link' })
    const incompatibleResult = await api('POST', `/admin/ad-requests/${incompatible.id}/approve`, { body: {} })
    assert.equal(incompatibleResult.status, 409)
    assert.equal(incompatibleResult.body.code, 'placement_incompatible')
  }

  const { campaign } = await createAdvertiserAndCampaign()
  const occupied = await createAd(campaign.id, { title: `${runId} occupant` })
  assert.equal(occupied.status, 201, JSON.stringify(occupied.body))

  const request = await insertRequest({ title: `${runId} capacity request` })
  const full = await api('POST', `/admin/ad-requests/${request.id}/approve`, { body: {} })
  assert.equal(full.status, 409)
  assert.equal(full.body.code, 'placement_full')

  const replacementMissing = await api('POST', `/admin/ad-requests/${request.id}/approve`, {
    body: { replaceCreativeId: 999999999 },
  })
  assert.equal(replacementMissing.status, 422)
  assert.ok(replacementMissing.body.fields.replaceCreativeId)

  const replaced = await api('POST', `/admin/ad-requests/${request.id}/approve`, {
    body: { replaceCreativeId: occupied.body.id, durationDays: 3, agreedAmount: 120 },
  })
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body))
  assert.equal(replaced.body.status, 'approved')
  if (replaced.body.creativeId) creatives.push(replaced.body.creativeId)
  if (replaced.body.campaignId) {
    campaigns.push(replaced.body.campaignId)
    const { rows: adv } = await query('SELECT advertiser_id FROM ad_campaigns WHERE id = $1', [
      replaced.body.campaignId,
    ])
    if (adv[0]?.advertiser_id) advertisers.push(adv[0].advertiser_id)
  }

  const { rows } = await query('SELECT is_active FROM ad_creatives WHERE id = $1', [occupied.body.id])
  assert.equal(rows[0].is_active, false)

  const rejectAgain = await api('POST', `/admin/ad-requests/${request.id}/reject`, { body: { note: 'x' } })
  assert.equal(rejectAgain.status, 409)
  const needsAgain = await api('POST', `/admin/ad-requests/${request.id}/needs-info`, { body: { note: 'x' } })
  assert.equal(needsAgain.status, 409)
})

test('ad request content/meta/fair-assign enforce closed, stale and capacity rules', async () => {
  const request = await insertRequest({ title: `${runId} editable request` })

  const missingNote = await api('POST', `/admin/ad-requests/${request.id}/needs-info`, { body: {} })
  assert.equal(missingNote.status, 422)

  const staleMeta = await api('PATCH', `/admin/ad-requests/${request.id}/meta`, {
    body: { internalNote: 'x', version: 99 },
  })
  assert.equal(staleMeta.status, 409)
  assert.equal(staleMeta.body.code, 'stale_version')

  const badAssignee = await api('PATCH', `/admin/ad-requests/${request.id}/meta`, {
    body: { assignedTo: '999999999', version: request.version },
  })
  assert.equal(badAssignee.status, 422)
  assert.ok(badAssignee.body.fields.assignedTo)

  const staleContent = await api('PATCH', `/admin/ad-requests/${request.id}/content`, {
    body: {
      advertiserName: `${runId} brand`,
      contactName: 'Contact',
      contactEmail: `edge-req-${runId}@example.test`,
      placementCode: fullPlacementCode,
      type: 'text-link',
      targetUrl: `https://example.test/${runId}`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      version: 99,
    },
  })
  assert.equal(staleContent.status, 409, JSON.stringify(staleContent.body))

  const badPlacement = await api('PATCH', `/admin/ad-requests/${request.id}/content`, {
    body: {
      advertiserName: `${runId} brand`,
      contactName: 'Contact',
      contactEmail: `edge-req-${runId}@example.test`,
      placementCode: 'not-a-real-placement',
      type: 'text-link',
      targetUrl: `https://example.test/${runId}`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      version: request.version,
    },
  })
  assert.equal(badPlacement.status, 422)

  const missingId = await api('POST', '/admin/ad-requests/999999999/assign-fair', {
    body: { version: 1 },
  })
  assert.equal(missingId.status, 404)

  const closed = await insertRequest({ status: 'approved' })
  const closedEdit = await api('PATCH', `/admin/ad-requests/${closed.id}/content`, {
    body: {
      advertiserName: `${runId} brand`,
      contactName: 'Contact',
      contactEmail: `edge-req-${runId}@example.test`,
      placementCode: fullPlacementCode,
      type: 'text-link',
      targetUrl: `https://example.test/${runId}`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      version: closed.version,
    },
  })
  assert.equal(closedEdit.status, 409)
  assert.equal(closedEdit.body.code, 'already_reviewed')

  const closedFair = await api('POST', `/admin/ad-requests/${closed.id}/assign-fair`, {
    body: { version: closed.version },
  })
  assert.equal(closedFair.status, 409)
  assert.equal(closedFair.body.code, 'already_reviewed')
})

test('content report queue filters, detail and dismissal are enforced', async () => {
  const { rows } = await query(
    `INSERT INTO content_reports
       (target_type, target_id, target_title, target_url, reason, details, reporter_email)
     VALUES ('news', 1, $1, '/news/x', 'spam', 'details text', 'reporter@example.test')
     RETURNING id`,
    [`${runId} reported title`],
  )
  const id = String(rows[0].id)
  reports.push(id)

  const list = await api('GET', `/admin/content-reports?status=open&targetType=news&q=${encodeURIComponent(runId)}&limit=5`)
  assert.equal(list.status, 200)
  assert.ok(list.body.items.some((item) => item.id === id))
  assert.ok(list.body.summary.open >= 1)

  const detail = await api('GET', `/admin/content-reports/${id}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.body.id, id)

  const badQuery = await api('GET', '/admin/content-reports?status=nope')
  assert.equal(badQuery.status, 422)

  const dismissed = await api('POST', `/admin/content-reports/${id}/resolve`, {
    body: { action: 'dismiss', note: null },
  })
  assert.equal(dismissed.status, 200, JSON.stringify(dismissed.body))
  assert.equal(dismissed.body.status, 'dismissed')

  const again = await api('POST', `/admin/content-reports/${id}/resolve`, {
    body: { action: 'dismiss' },
  })
  assert.equal(again.status, 409)
  assert.equal(again.body.code, 'already_reviewed')

  const missing = await api('GET', '/admin/content-reports/999999999')
  assert.equal(missing.status, 404)
})

test('business references, duplicate slugs, publish and delete report real errors', async () => {
  const badCategory = await api('POST', '/admin/businesses', {
    body: { name: `Bad ${runId}`, slug: '', categoryId: '999999999', cityId },
  })
  assert.equal(badCategory.status, 422, JSON.stringify(badCategory.body))
  assert.ok(badCategory.body.fields.categoryId, JSON.stringify(badCategory.body))

  const badCity = await api('POST', '/admin/businesses', {
    body: { name: `Bad city ${runId}`, slug: '', categoryId, cityId: '999999999' },
  })
  assert.equal(badCity.status, 422, JSON.stringify(badCity.body))
  assert.ok(badCity.body.fields.cityId, JSON.stringify(badCity.body))

  const created = await api('POST', '/admin/businesses', {
    body: { name: `${runId} business`, slug: `${runId}-business`, categoryId, cityId },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  companies.push(created.body.id)

  const duplicate = await api('POST', '/admin/businesses', {
    body: { name: `${runId} other`, slug: `${runId}-business`, categoryId, cityId },
  })
  assert.equal(duplicate.status, 422)
  assert.ok(duplicate.body.fields.slug)

  const missingPatch = await api('PATCH', '/admin/businesses/999999999', { body: { tagline: 'x' } })
  assert.equal(missingPatch.status, 404)

  const missingPublish = await api('PATCH', '/admin/businesses/999999999/publish', {
    body: { isPublished: true },
  })
  assert.equal(missingPublish.status, 404)

  const missingDelete = await api('DELETE', '/admin/businesses/999999999')
  assert.equal(missingDelete.status, 404)
})

test('team changes validate no-op, self lockout, missing/stale users and suspension', async () => {
  const noChange = await api('PATCH', `/admin/team/${moderatorId}`, { body: { version: 1 } })
  assert.equal(noChange.status, 422)
  assert.ok(noChange.body.fields.role)

  const selfSuspend = await api('PATCH', `/admin/team/${adminId}`, {
    body: { status: 'suspended', version: 1 },
  })
  assert.equal(selfSuspend.status, 409)
  assert.equal(selfSuspend.body.code, 'self_lockout')

  const missing = await api('PATCH', '/admin/team/999999999', { body: { role: 'member', version: 1 } })
  assert.equal(missing.status, 404)

  const { rows } = await query('SELECT version FROM users WHERE id = $1', [moderatorId])
  const stale = await api('PATCH', `/admin/team/${moderatorId}`, {
    body: { role: 'finance', version: Number(rows[0].version) + 10 },
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.code, 'stale_version')

  const suspended = await api('PATCH', `/admin/team/${moderatorId}`, {
    body: { status: 'suspended', version: Number(rows[0].version) },
  })
  assert.equal(suspended.status, 200, JSON.stringify(suspended.body))
  assert.equal(suspended.body.status, 'suspended')
  const sessions = await query(
    'SELECT count(*)::int AS count FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL',
    [moderatorId],
  )
  assert.equal(sessions.rows[0].count, 0)

  await query("UPDATE users SET role = 'moderator', status = 'active' WHERE id = $1", [moderatorId])
})

test('audit filters, notification retry and search gaps expose their errors', async () => {
  const byEntity = await api('GET', `/admin/audit?entityType=ad&entityId=1&actor=${adminId}&limit=2&offset=0`)
  assert.equal(byEntity.status, 200)
  assert.ok(Array.isArray(byEntity.body.items))

  const cursor = await api('GET', '/admin/audit?mode=cursor&limit=2')
  assert.equal(cursor.status, 200)
  assert.ok(Array.isArray(cursor.body.items))

  const cursorInvalid = await api('GET', '/admin/audit?mode=cursor&cursor=bad')
  assert.equal(cursorInvalid.status, 422)

  const notFound = await api('POST', '/admin/notifications/999999999/retry')
  assert.equal(notFound.status, 404)

  const { rows } = await query(
    `INSERT INTO notification_outbox (recipient, template, status)
     VALUES ($1, 'request_approved', 'sent') RETURNING id`,
    [`edge-outbox-${runId}@example.test`],
  )
  const notificationId = String(rows[0].id)
  const notRetryable = await api('POST', `/admin/notifications/${notificationId}/retry`)
  assert.equal(notRetryable.status, 409)
  assert.equal(notRetryable.body.code, 'not_retryable')
  await query('DELETE FROM notification_outbox WHERE id = $1', [notificationId])

  const badScope = await api('GET', '/admin/search-gaps?scope=nope')
  assert.equal(badScope.status, 422)

  const options = await api('GET', '/admin/news-options')
  assert.equal(options.status, 200)
  assert.ok(Array.isArray(options.body.categories))
  assert.ok(Array.isArray(options.body.sources))
})
