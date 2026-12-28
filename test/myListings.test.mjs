import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { config } from '../src/config.js'

const ORIGIN = 'http://localhost:5180'
const runId = randomUUID().slice(0, 8)
const password = 'MyListingsPass123!'
const ownerEmail = `owner-${runId}@example.test`
const otherEmail = `other-${runId}@example.test`
const adminEmail = `admin-${runId}@example.test`

let app
let ownerCookie
let otherCookie
let adminCookie
let ownerId
let otherId
let adminId
let jobCategory
let classifiedCategory
const createdJobIds = []
const createdClassifiedIds = []

async function signup(email, displayName, remoteAddress) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress,
    payload: { displayName, email, password },
  })
  assert.equal(res.statusCode, 201, res.body)
  const sid = res.cookies.find((c) => c.name === config.session.cookieName)?.value
  const csrf = res.cookies.find((c) => c.name === 'tillsamans_csrf')?.value
  assert.ok(sid && csrf)
  return {
    id: res.json().user.id,
    cookie: `${config.session.cookieName}=${sid}; tillsamans_csrf=${csrf}`,
    csrf,
  }
}

before(async () => {
  app = await buildApp({ logger: false })
  const jobCat = await query('SELECT slug FROM job_categories WHERE is_active ORDER BY id LIMIT 1')
  const clsCat = await query('SELECT slug FROM classified_categories WHERE is_active ORDER BY id LIMIT 1')
  jobCategory = jobCat.rows[0].slug
  classifiedCategory = clsCat.rows[0].slug

  const owner = await signup(ownerEmail, 'صاحب آگهی', '203.0.113.101')
  ownerId = owner.id
  ownerCookie = owner

  const other = await signup(otherEmail, 'کاربر دیگر', '203.0.113.102')
  otherId = other.id
  otherCookie = other

  const admin = await signup(adminEmail, 'مدیر بررسی', '203.0.113.109')
  adminId = admin.id
  adminCookie = admin
  await query("UPDATE users SET role = 'admin' WHERE id = $1", [adminId])
})

after(async () => {
  if (createdJobIds.length) {
    await query('DELETE FROM job_ads WHERE id = ANY($1::bigint[])', [createdJobIds])
  }
  if (createdClassifiedIds.length) {
    await query('DELETE FROM classified_ads WHERE id = ANY($1::bigint[])', [createdClassifiedIds])
  }
  await query('DELETE FROM notification_outbox WHERE recipient = $1', [ownerEmail])
  await query('DELETE FROM users WHERE id = ANY($1::bigint[])', [[ownerId, otherId, adminId].filter(Boolean)])
  await app?.close()
  await closePool()
})

test('anonymous users receive 401 when posting ads or accessing /api/my/listings', async () => {
  const postJob = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.103',
    payload: {
      title: 'Anonymous Job',
      description: 'Should be rejected without login session.',
      categorySlug: jobCategory,
      employmentType: 'full-time',
      companyName: 'Anon AB',
      contactEmail: 'anon@example.test',
    },
  })
  assert.equal(postJob.statusCode, 401)
  assert.equal(postJob.json().code, 'unauthorized')

  const postClassified = await app.inject({
    method: 'POST',
    url: '/api/classifieds',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.103',
    payload: {
      title: 'Anonymous Item',
      description: 'Should be rejected without login session.',
      categorySlug: classifiedCategory,
      priceType: 'free',
      contactName: 'Anon',
      contactEmail: 'anon@example.test',
    },
  })
  assert.equal(postClassified.statusCode, 401)
  assert.equal(postClassified.json().code, 'unauthorized')

  const uploadImg = await app.inject({
    method: 'POST',
    url: '/api/classifieds/images',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.103',
  })
  assert.equal(uploadImg.statusCode, 401)

  const listMine = await app.inject({
    method: 'GET',
    url: '/api/my/listings',
    headers: { origin: ORIGIN },
  })
  assert.equal(listMine.statusCode, 401)
})

test('authenticated browser mutation without CSRF token is rejected with 403', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: {
      origin: ORIGIN,
      cookie: ownerCookie.cookie,
      'sec-fetch-site': 'same-origin',
    },
    remoteAddress: '203.0.113.104',
    payload: {
      title: 'Missing CSRF Job',
      description: 'Valid description for csrf verification test.',
      categorySlug: jobCategory,
      employmentType: 'full-time',
      companyName: 'CSRF AB',
      contactEmail: ownerEmail,
    },
  })
  assert.equal(res.statusCode, 403)
  assert.equal(res.json().code, 'csrf_token_invalid')
})

test('owner can create, list, inspect, edit, renew, and close job & classified ads while another user gets 404 (IDOR-safe)', async () => {
  const jobRes = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: {
      origin: ORIGIN,
      cookie: ownerCookie.cookie,
      'x-csrf-token': ownerCookie.csrf,
    },
    remoteAddress: '203.0.113.105',
    payload: {
      title: `My Job ${runId}`,
      description: 'توضیحات کامل آگهی کاری برای تست مدیریت از پروفایل.',
      categorySlug: jobCategory,
      employmentType: 'full-time',
      companyName: 'Hamvatan AB',
      contactEmail: ownerEmail,
    },
  })
  assert.equal(jobRes.statusCode, 201, jobRes.body)
  const jobId = jobRes.json().id
  createdJobIds.push(jobId)

  const clsRes = await app.inject({
    method: 'POST',
    url: '/api/classifieds',
    headers: {
      origin: ORIGIN,
      cookie: ownerCookie.cookie,
      'x-csrf-token': ownerCookie.csrf,
    },
    remoteAddress: '203.0.113.105',
    payload: {
      title: `My Bike ${runId}`,
      description: 'دوچرخه تمیز شهری برای فروش در استکهلم.',
      categorySlug: classifiedCategory,
      priceType: 'fixed',
      priceAmount: 1800,
      contactName: 'صاحب آگهی',
      contactEmail: ownerEmail,
    },
  })
  assert.equal(clsRes.statusCode, 201, clsRes.body)
  const clsId = clsRes.json().id
  createdClassifiedIds.push(clsId)

  // Owner sees both ads in /api/my/listings with Cache-Control: no-store
  const listRes = await app.inject({
    method: 'GET',
    url: '/api/my/listings',
    headers: { origin: ORIGIN, cookie: ownerCookie.cookie },
  })
  assert.equal(listRes.statusCode, 200)
  assert.equal(listRes.headers['cache-control'], 'no-store')
  const items = listRes.json().items
  assert.equal(items.length, 2)
  assert.ok(items.some((i) => i.kind === 'job' && i.id === jobId))
  assert.ok(items.some((i) => i.kind === 'classified' && i.id === clsId))

  // Other user sees empty list and gets 404 on every owner endpoint (IDOR protection)
  const otherList = await app.inject({
    method: 'GET',
    url: '/api/my/listings',
    headers: { origin: ORIGIN, cookie: otherCookie.cookie },
  })
  assert.equal(otherList.statusCode, 200)
  assert.equal(otherList.json().items.length, 0)

  for (const [method, url, payload] of [
    ['GET', `/api/my/listings/job/${jobId}`, undefined],
    ['PATCH', `/api/my/listings/job/${jobId}`, { title: 'Hacked' }],
    ['POST', `/api/my/listings/job/${jobId}/renew`, undefined],
    ['POST', `/api/my/listings/job/${jobId}/close`, undefined],
  ]) {
    const idor = await app.inject({
      method,
      url,
      headers: {
        origin: ORIGIN,
        cookie: otherCookie.cookie,
        'x-csrf-token': otherCookie.csrf,
      },
      ...(payload ? { payload } : {}),
    })
    assert.equal(idor.statusCode, 404, `${method} ${url} must return 404 for non-owner`)
  }

  // Publish job so we can test renew + edit -> pending_review + close
  await query("UPDATE job_ads SET status = 'active', published_at = now(), expires_at = now() + interval '10 days' WHERE id = $1", [jobId])

  const renewRes = await app.inject({
    method: 'POST',
    url: `/api/my/listings/job/${jobId}/renew`,
    headers: {
      origin: ORIGIN,
      cookie: ownerCookie.cookie,
      'x-csrf-token': ownerCookie.csrf,
    },
  })
  assert.equal(renewRes.statusCode, 200, renewRes.body)
  assert.equal(renewRes.json().status, 'active')
  assert.ok(renewRes.json().renewedAt)

  // Owner edits job -> returns to pending_review
  const editRes = await app.inject({
    method: 'PATCH',
    url: `/api/my/listings/job/${jobId}`,
    headers: {
      origin: ORIGIN,
      cookie: ownerCookie.cookie,
      'x-csrf-token': ownerCookie.csrf,
    },
    payload: {
      title: `Updated Job ${runId}`,
      description: 'توضیحات ویرایش‌شدهٔ آگهی کاری از داخل پروفایل.',
      categorySlug: jobCategory,
      citySlug: null,
      employmentType: 'remote',
      companyName: 'Hamvatan AB',
      contactEmail: ownerEmail,
      contactPhone: null,
      applyUrl: null,
      salaryMin: 45000,
      salaryMax: 60000,
    },
  })
  assert.equal(editRes.statusCode, 200, editRes.body)
  assert.equal(editRes.json().title, `Updated Job ${runId}`)
  assert.equal(editRes.json().status, 'pending_review')

  // Owner closes classified -> permanently closed
  const closeRes = await app.inject({
    method: 'POST',
    url: `/api/my/listings/classified/${clsId}/close`,
    headers: {
      origin: ORIGIN,
      cookie: ownerCookie.cookie,
      'x-csrf-token': ownerCookie.csrf,
    },
  })
  assert.equal(closeRes.statusCode, 200, closeRes.body)
  assert.ok(closeRes.json().closedAt)
  assert.equal(closeRes.json().canEdit, false)
  assert.equal(closeRes.json().canClose, false)
})

test('full moderation lifecycle: submit -> admin approve -> user edit -> hidden & back in admin queue -> admin re-approve -> user delete', async () => {
  const initialTitle = `Lifecycle Job ${runId}`
  const editedTitle = `Lifecycle Job Edited ${runId}`

  // 1. User posts ad -> pending_review & NOT visible on public /api/jobs
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: {
      origin: ORIGIN,
      cookie: ownerCookie.cookie,
      'x-csrf-token': ownerCookie.csrf,
    },
    remoteAddress: '203.0.113.110',
    payload: {
      title: initialTitle,
      description: 'توضیحات اولیه آگهی کاری برای تست چرخه کامل تأیید و ویرایش.',
      categorySlug: jobCategory,
      employmentType: 'full-time',
      companyName: 'Lifecycle AB',
      contactEmail: ownerEmail,
    },
  })
  assert.equal(createRes.statusCode, 201, createRes.body)
  const { id: jobId, slug } = createRes.json()
  createdJobIds.push(jobId)
  assert.equal(createRes.json().status, 'pending_review')

  const publicBeforeApprove = await app.inject({ method: 'GET', url: `/api/jobs/${slug}` })
  assert.equal(publicBeforeApprove.statusCode, 404)

  // 2. Admin sees ad in pending queue and approves it
  const adminQueue1 = await app.inject({
    method: 'GET',
    url: `/api/admin/listings?kind=job&status=pending_review&q=${encodeURIComponent(initialTitle)}`,
    headers: { origin: ORIGIN, cookie: adminCookie.cookie },
  })
  assert.equal(adminQueue1.statusCode, 200, adminQueue1.body)
  const pending1 = adminQueue1.json().items.find((item) => item.id === jobId)
  assert.ok(pending1, 'newly submitted job must appear in admin pending_review queue')

  const approve1 = await app.inject({
    method: 'POST',
    url: `/api/admin/listings/job/${jobId}/approve`,
    headers: {
      origin: ORIGIN,
      cookie: adminCookie.cookie,
      'x-csrf-token': adminCookie.csrf,
    },
    payload: { durationDays: 30, version: pending1.version },
  })
  assert.equal(approve1.statusCode, 200, approve1.body)
  assert.equal(approve1.json().status, 'active')

  const publicAfterApprove1 = await app.inject({ method: 'GET', url: `/api/jobs/${slug}` })
  assert.equal(publicAfterApprove1.statusCode, 200)
  assert.equal(publicAfterApprove1.json().title, initialTitle)

  // 3. User edits ad from profile -> returns to pending_review & immediately hidden from public
  const editRes = await app.inject({
    method: 'PATCH',
    url: `/api/my/listings/job/${jobId}`,
    headers: {
      origin: ORIGIN,
      cookie: ownerCookie.cookie,
      'x-csrf-token': ownerCookie.csrf,
    },
    payload: {
      title: editedTitle,
      description: 'توضیحات ویرایش‌شده آگهی کاری که باید دوباره در پنل مدیریت تأیید شود.',
      categorySlug: jobCategory,
      citySlug: null,
      employmentType: 'remote',
      companyName: 'Lifecycle AB',
      contactEmail: ownerEmail,
      contactPhone: null,
      applyUrl: null,
      salaryMin: 50000,
      salaryMax: 65000,
    },
  })
  assert.equal(editRes.statusCode, 200, editRes.body)
  assert.equal(editRes.json().status, 'pending_review')

  const publicAfterEdit = await app.inject({ method: 'GET', url: `/api/jobs/${slug}` })
  assert.equal(publicAfterEdit.statusCode, 404, 'edited ad must be hidden until admin re-approves')

  // 4. Edited ad re-enters admin pending queue with publishedAt preserved (signals edit re-review)
  const adminQueue2 = await app.inject({
    method: 'GET',
    url: `/api/admin/listings?kind=job&status=pending_review&q=${encodeURIComponent(editedTitle)}`,
    headers: { origin: ORIGIN, cookie: adminCookie.cookie },
  })
  assert.equal(adminQueue2.statusCode, 200, adminQueue2.body)
  const pending2 = adminQueue2.json().items.find((item) => item.id === jobId)
  assert.ok(pending2, 'edited job must re-appear in admin pending_review queue')
  assert.ok(pending2.publishedAt, 'edited job retains publishedAt so admin sees it is a re-review')

  // 5. Admin re-approves edited ad -> becomes active & visible with updated title
  const approve2 = await app.inject({
    method: 'POST',
    url: `/api/admin/listings/job/${jobId}/approve`,
    headers: {
      origin: ORIGIN,
      cookie: adminCookie.cookie,
      'x-csrf-token': adminCookie.csrf,
    },
    payload: { durationDays: 30, version: pending2.version },
  })
  assert.equal(approve2.statusCode, 200, approve2.body)
  assert.equal(approve2.json().status, 'active')

  const publicAfterApprove2 = await app.inject({ method: 'GET', url: `/api/jobs/${slug}` })
  assert.equal(publicAfterApprove2.statusCode, 200)
  assert.equal(publicAfterApprove2.json().title, editedTitle)

  // 6. User deletes/closes ad from profile -> hidden from public immediately
  const closeRes = await app.inject({
    method: 'POST',
    url: `/api/my/listings/job/${jobId}/close`,
    headers: {
      origin: ORIGIN,
      cookie: ownerCookie.cookie,
      'x-csrf-token': ownerCookie.csrf,
    },
  })
  assert.equal(closeRes.statusCode, 200, closeRes.body)
  assert.ok(closeRes.json().closedAt)

  const publicAfterClose = await app.inject({ method: 'GET', url: `/api/jobs/${slug}` })
  assert.equal(publicAfterClose.statusCode, 410, 'deleted/closed ad must return 410 Gone publicly')

  const publicListAfterClose = await app.inject({
    method: 'GET',
    url: `/api/jobs?q=${encodeURIComponent(editedTitle)}`,
  })
  assert.equal(publicListAfterClose.statusCode, 200)
  assert.equal(
    publicListAfterClose.json().items.some((item) => item.slug === slug),
    false,
    'deleted/closed ad must not appear in public jobs list',
  )
})
