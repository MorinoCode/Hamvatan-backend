import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { buildListingPayload, emptyListingForm } from '../../frontend/src/lib/listingForm.ts'

// بازبینی آگهی‌های کاربر: ناظر/مدیر باید بتواند آگهی `pending_review` را تأیید
// (انتشار فوری) یا رد کند؛ دامنه ناظر، تعارض بررسی دوباره، اعتبارسنجی و ردپای
// audit/اعلان همه از مسیر واقعی API بررسی می‌شوند.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const AUTHOR_EMAIL = `moderation-author-${runId}@example.test`
const MODERATOR_EMAIL = `moderation-mod-${runId}@example.test`
const ADMIN_EMAIL = `moderation-admin-${runId}@example.test`
const PASSWORD = 'Moderation123'

let app
let authorCookie
let moderatorCookie
let adminCookie
const touchedIds = { classified: [], job: [] }

function classifiedValues(overrides = {}) {
  return {
    ...emptyListingForm('classified'),
    title: `آگهی بازبینی ${runId}`,
    description: 'آگهی آزمون برای مسیر تأیید و رد بازبین',
    categorySlug: 'housing',
    citySlug: 'stockholm',
    contactName: 'آزمون بازبینی',
    contactEmail: AUTHOR_EMAIL,
    ...overrides,
  }
}

function jobValues(overrides = {}) {
  return {
    ...emptyListingForm('job'),
    title: `موقعیت بازبینی ${runId}`,
    description: 'شرح موقعیت برای آزمون تأیید آگهی کاری',
    categorySlug: 'it',
    contactEmail: AUTHOR_EMAIL,
    companyName: 'Moderation Test AB',
    ...overrides,
  }
}

async function api(method, url, { body, cookie, remoteAddress = '203.0.113.90' } = {}) {
  // مسیرها یک بار با /api نوشته می‌شوند؛ اینجا یکدست می‌شود.
  const fullUrl = url.startsWith('/api/') ? url : `/api${url}`
  const response = await app.inject({
    method,
    url: fullUrl,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress,
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })

  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed, headers: response.headers }
}

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function signup(email, displayName, role) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.91',
    payload: { displayName, email, password: PASSWORD },
  })
  assert.equal(response.statusCode, 201, response.body)
  if (role !== 'member') await query('UPDATE users SET role = $1 WHERE email = $2', [role, email])
  return cookieOf(response)
}

async function submitClassified(overrides = {}) {
  const response = await api('POST', '/api/classifieds', {
    body: buildListingPayload(classifiedValues(overrides), null),
    cookie: authorCookie,
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  touchedIds.classified.push(response.body.id)
  return response.body
}

async function submitJob(overrides = {}) {
  const response = await api('POST', '/api/jobs', {
    body: buildListingPayload(jobValues(overrides), null),
    cookie: authorCookie,
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  touchedIds.job.push(response.body.id)
  return response.body
}

before(async () => {
  app = await buildApp({ logger: false })
  authorCookie = await signup(AUTHOR_EMAIL, 'نویسنده آزمون', 'member')
  moderatorCookie = await signup(MODERATOR_EMAIL, 'ناظر آزمون', 'moderator')
  adminCookie = await signup(ADMIN_EMAIL, 'مدیر آزمون', 'admin')
})

after(async () => {
  // audit حذف نمی‌شود تا زنجیره‌ی hash نشکند؛ retention دوره‌ای پاکش می‌کند.
  await query('DELETE FROM notification_outbox WHERE recipient = $1', [AUTHOR_EMAIL])
  await query('DELETE FROM classified_ads WHERE contact_email = $1', [AUTHOR_EMAIL])
  await query('DELETE FROM job_ads WHERE contact_email = $1', [AUTHOR_EMAIL])
  await query('DELETE FROM users WHERE email = ANY($1)', [
    [AUTHOR_EMAIL, MODERATOR_EMAIL, ADMIN_EMAIL],
  ])
  await app.close()
  await closePool()
})

test('the review queue is closed to guests and plain members', async () => {
  const anonymous = await api('GET', '/admin/listings')
  assert.equal(anonymous.status, 401)
  assert.equal(anonymous.body.code, 'unauthorized')

  const member = await api('GET', '/admin/listings', { cookie: authorCookie })
  assert.equal(member.status, 403)
  assert.equal(member.body.code, 'forbidden')

  const memberApprove = await api('POST', '/admin/listings/classified/1/approve', {
    body: {},
    cookie: authorCookie,
  })
  assert.equal(memberApprove.status, 403)
})

test('a moderator sees both pending ad kinds with queue counters', async () => {
  const classified = await submitClassified()
  const job = await submitJob()

  const list = await api('GET', '/admin/listings?status=pending_review&limit=50', {
    cookie: moderatorCookie,
  })
  assert.equal(list.status, 200, JSON.stringify(list.body))
  const items = list.body.items
  assert.ok(
    items.some((item) => item.kind === 'classified' && item.id === classified.id),
    'آگهی متفرقه در صف ناظر است',
  )
  assert.ok(
    items.some((item) => item.kind === 'job' && item.id === job.id),
    'آگهی کاری در صف ناظر است',
  )
  assert.ok(list.body.summary.pending >= 2)
  assert.ok(list.body.summary.pendingClassified >= 1)
  assert.ok(list.body.summary.pendingJob >= 1)

  const filtered = await api('GET', '/admin/listings?kind=job&limit=50', { cookie: moderatorCookie })
  assert.equal(filtered.status, 200)
  assert.ok(filtered.body.items.every((item) => item.kind === 'job'))

  const searched = await api(`GET`, `/admin/listings?q=${encodeURIComponent(runId)}`, {
    cookie: moderatorCookie,
  })
  assert.ok(searched.body.items.length >= 2, 'جست‌وجو در عنوان/ایمیل کار می‌کند')
})

test('approving a classified ad publishes it and records audit plus notification', async () => {
  const created = await submitClassified({ title: `آگهی تأییدی ${runId}` })

  const approved = await api('POST', `/admin/listings/classified/${created.id}/approve`, {
    body: { durationDays: 14 },
    cookie: moderatorCookie,
  })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))
  assert.equal(approved.body.status, 'active')
  assert.equal(approved.body.kind, 'classified')
  assert.ok(approved.body.publishedAt, 'زمان انتشار ثبت شد')
  assert.ok(approved.body.expiresAt, 'زمان انقضا ثبت شد')

  const published = await api('GET', '/api/classifieds?limit=50')
  assert.equal(published.status, 200)
  assert.ok(
    published.body.items.some((item) => item.title === `آگهی تأییدی ${runId}`),
    'آگهی تأییدشده در فهرست عمومی دیده می‌شود',
  )

  const status = await api('GET', `/api/classifieds/status/${created.statusToken}`)
  assert.equal(status.status, 200)
  assert.equal(status.body.status, 'active')

  const audit = await query(
    "SELECT action FROM admin_audit_log WHERE entity_type = 'listing' AND entity_id = $1 ORDER BY id DESC LIMIT 1",
    [created.id],
  )
  assert.equal(audit.rows[0]?.action, 'listing.approve')

  const outbox = await query(
    'SELECT template, status FROM notification_outbox WHERE recipient = $1 AND template = $2 ORDER BY id DESC LIMIT 1',
    [AUTHOR_EMAIL, 'listing_approved'],
  )
  assert.equal(outbox.rowCount, 1, 'اعلان تأیید در صف اعلان‌ها ثبت شد')
  assert.equal(outbox.rows[0].status, 'queued')
})

test('approving a job ad publishes it in the public jobs list', async () => {
  const created = await submitJob({ title: `موقعیت تأییدی ${runId}` })

  const approved = await api('POST', `/admin/listings/job/${created.id}/approve`, {
    body: {},
    cookie: adminCookie,
  })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))
  assert.equal(approved.body.status, 'active')

  const published = await api('GET', '/api/jobs?limit=50')
  assert.ok(
    published.body.items.some((item) => item.title === `موقعیت تأییدی ${runId}`),
    'آگهی کاری تأییدشده در فهرست عمومی است',
  )
})

test('rejecting an ad stores the reason and keeps it out of the public list', async () => {
  const created = await submitClassified({ title: `آگهی ردشده ${runId}` })

  const rejected = await api('POST', `/admin/listings/classified/${created.id}/reject`, {
    body: { note: 'تصویر و قیمت ناقص است', reason: 'incomplete' },
    cookie: moderatorCookie,
  })
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body))
  assert.equal(rejected.body.status, 'rejected')
  assert.equal(rejected.body.reviewNote, 'تصویر و قیمت ناقص است')
  assert.equal(rejected.body.rejectionReason, 'incomplete')

  const published = await api('GET', '/api/classifieds?limit=50')
  assert.equal(
    published.body.items.some((item) => item.title === `آگهی ردشده ${runId}`),
    false,
    'آگهی ردشده منتشر نمی‌شود',
  )

  const status = await api('GET', `/api/classifieds/status/${created.statusToken}`)
  assert.equal(status.body.status, 'rejected')

  const outbox = await query(
    'SELECT template FROM notification_outbox WHERE recipient = $1 AND template = $2 ORDER BY id DESC LIMIT 1',
    [AUTHOR_EMAIL, 'listing_rejected'],
  )
  assert.equal(outbox.rowCount, 1)

  const audit = await query(
    "SELECT action FROM admin_audit_log WHERE entity_type = 'listing' AND entity_id = $1 ORDER BY id DESC LIMIT 1",
    [created.id],
  )
  assert.equal(audit.rows[0]?.action, 'listing.reject')
})

test('reviewing the same ad twice is a conflict, not a silent overwrite', async () => {
  const created = await submitClassified({ title: `آگهی تعارض ${runId}` })

  const first = await api('POST', `/admin/listings/classified/${created.id}/approve`, {
    body: {},
    cookie: moderatorCookie,
  })
  assert.equal(first.status, 200)

  const again = await api('POST', `/admin/listings/classified/${created.id}/approve`, {
    body: {},
    cookie: moderatorCookie,
  })
  assert.equal(again.status, 409)
  assert.equal(again.body.code, 'already_reviewed')

  const rejectAfter = await api('POST', `/admin/listings/classified/${created.id}/reject`, {
    body: { note: 'تلاش برای رد پس از تأیید' },
    cookie: moderatorCookie,
  })
  assert.equal(rejectAfter.status, 409)
  assert.equal(rejectAfter.body.code, 'already_reviewed')

  const row = await query('SELECT status FROM classified_ads WHERE id = $1', [created.id])
  assert.equal(row.rows[0].status, 'active', 'وضعیت پس از تعارض دست‌نخورده ماند')
})

test('moderation rejects bad input with field-level errors', async () => {
  const created = await submitClassified({ title: `آگهی اعتبارسنجی ${runId}` })

  const noNote = await api('POST', `/admin/listings/classified/${created.id}/reject`, {
    body: { reason: 'other' },
    cookie: moderatorCookie,
  })
  assert.equal(noNote.status, 422)
  assert.ok(noNote.body.fields.note, JSON.stringify(noNote.body))

  const longNote = await api('POST', `/admin/listings/classified/${created.id}/reject`, {
    body: { note: 'x'.repeat(501) },
    cookie: moderatorCookie,
  })
  assert.equal(longNote.status, 422)
  assert.ok(longNote.body.fields.note)

  const badDuration = await api('POST', `/admin/listings/classified/${created.id}/approve`, {
    body: { durationDays: 500 },
    cookie: moderatorCookie,
  })
  assert.equal(badDuration.status, 422)
  assert.ok(badDuration.body.fields.durationDays)

  const badKind = await api('POST', `/admin/listings/sponsored/1/approve`, {
    body: {},
    cookie: moderatorCookie,
  })
  assert.equal(badKind.status, 422)
  assert.ok(badKind.body.fields.kind)

  const missing = await api('POST', '/admin/listings/classified/999999999/approve', {
    body: {},
    cookie: moderatorCookie,
  })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.code, 'not_found')

  const badFilter = await api('GET', '/admin/listings?status=unknown', { cookie: moderatorCookie })
  assert.equal(badFilter.status, 422)
})

test('the moderator allowlist stays scoped to the review domain', async () => {
  const ads = await api('GET', '/admin/ads', { cookie: moderatorCookie })
  assert.equal(ads.status, 200, 'ناظر فقط خواندن تبلیغات را دارد')

  const createAd = await api('POST', '/admin/ads', { body: {}, cookie: moderatorCookie })
  assert.equal(createAd.status, 403, 'ناظر اجازه تغییر تبلیغات را ندارد')

  const businesses = await api('GET', '/admin/businesses', { cookie: moderatorCookie })
  assert.equal(businesses.status, 403, 'دامنه ناظر بیرون از بازبینی بسته است')

  const listings = await api('GET', '/admin/listings', { cookie: moderatorCookie })
  assert.equal(listings.status, 200, 'ناظر به صف آگهی‌های کاربر دسترسی دارد')
})
