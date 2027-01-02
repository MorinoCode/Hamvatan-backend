import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { normalizePhone } from '../src/lib/listingSubmission.js'

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `wave2-admin-${runId}@example.test`
const PASSWORD = 'Wave2Password123!'

let app
let adminCookie

async function signupAdmin() {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { displayName: 'آزمون موج دوم', email: ADMIN_EMAIL, password: PASSWORD },
  })
  assert.equal(res.statusCode, 201, res.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [ADMIN_EMAIL])
  return res.cookies.find((c) => c.name === 'tillsamans_sid')?.value
}

before(async () => {
  app = await buildApp({ logger: false })
  adminCookie = await signupAdmin()
})

after(async () => {
  await app.close()
  await closePool()
})

test('wave2: normalizePhone converts Persian and Arabic digits before stripping', () => {
  assert.equal(normalizePhone('۰۷۰ ۱۲۳ ۴۵ ۶۷'), '+46701234567')
  assert.equal(normalizePhone('٠٧٠١٢٣٤٥٦٧'), '+46701234567')
  assert.equal(normalizePhone('+۴۶ ۷۰ ۱۲۳ ۴۵ ۶۷'), '+46701234567')
})

test('wave2: GET /api/admin/ad-requests?overdue=only filters properly and listings summary.overdue is numeric', async () => {
  const old = await query(
    `INSERT INTO ad_requests (advertiser_name, contact_name, contact_email, message, status, created_at)
     VALUES ($1, 'قدیمی', $2, 'تست دیرکرد', 'pending', now() - interval '72 hours')
     RETURNING id`,
    [`دیرکرد ${runId}`, `old-${runId}@example.test`],
  )
  const fresh = await query(
    `INSERT INTO ad_requests (advertiser_name, contact_name, contact_email, message, status, created_at)
     VALUES ($1, 'تازه', $2, 'تست جدید', 'pending', now())
     RETURNING id`,
    [`تازه ${runId}`, `new-${runId}@example.test`],
  )
  const res = await app.inject({
    method: 'GET',
    url: '/api/admin/ad-requests?overdue=only',
    headers: { origin: ORIGIN },
    cookies: { tillsamans_sid: adminCookie },
  })
  assert.equal(res.statusCode, 200, res.body)
  const ids = res.json().items.map((item) => String(item.id))
  assert.ok(ids.includes(String(old.rows[0].id)))
  assert.ok(!ids.includes(String(fresh.rows[0].id)))

  const listings = await app.inject({
    method: 'GET',
    url: '/api/admin/listings',
    headers: { origin: ORIGIN },
    cookies: { tillsamans_sid: adminCookie },
  })
  assert.equal(listings.statusCode, 200, listings.body)
  const overdue = listings.json().summary.overdue
  assert.equal(typeof overdue, 'number')
  assert.ok(Number.isFinite(overdue) && overdue >= 0)
})

test('wave2: content reports match public views (nullable expires_at and future published_at)', async () => {
  const { rows: catRows } = await query("SELECT id FROM job_categories WHERE slug = 'it' LIMIT 1")
  const categoryId = catRows[0].id

  const noExpiry = await query(
    `INSERT INTO job_ads (slug, title, description, company_name, contact_email, employment_type, category_id, status, published_at, expires_at)
     VALUES ($1, 'شغل بدون انقضا', 'توضیح آزمایشی شغل بدون تاریخ انقضا', 'شرکت', 'a@example.test', 'full_time', $2, 'active', now() - interval '1 hour', NULL)
     RETURNING id`,
    [`no-exp-${runId}`, categoryId],
  )
  const futureAd = await query(
    `INSERT INTO job_ads (slug, title, description, company_name, contact_email, employment_type, category_id, status, published_at, expires_at)
     VALUES ($1, 'شغل آینده', 'توضیح آزمایشی شغل زمان‌بندی‌شده آینده', 'شرکت', 'b@example.test', 'full_time', $2, 'active', now() + interval '2 days', now() + interval '30 days')
     RETURNING id`,
    [`future-${runId}`, categoryId],
  )

  const ok = await app.inject({
    method: 'POST',
    url: '/api/reports',
    headers: { origin: ORIGIN },
    remoteAddress: '198.51.100.81',
    payload: { targetType: 'job', targetId: String(noExpiry.rows[0].id), reason: 'spam' },
  })
  assert.equal(ok.statusCode, 201, ok.body)

  const future = await app.inject({
    method: 'POST',
    url: '/api/reports',
    headers: { origin: ORIGIN },
    remoteAddress: '198.51.100.82',
    payload: { targetType: 'job', targetId: String(futureAd.rows[0].id), reason: 'spam' },
  })
  assert.equal(future.statusCode, 404, future.body)
})

test('wave2: GET /api/ads returns 304 when If-None-Match matches ETag', async () => {
  const first = await app.inject({ method: 'GET', url: '/api/ads?placements=home-hero' })
  assert.equal(first.statusCode, 200)
  const etag = first.headers.etag
  assert.ok(etag)

  const second = await app.inject({
    method: 'GET',
    url: '/api/ads?placements=home-hero',
    headers: { 'if-none-match': etag },
  })
  assert.equal(second.statusCode, 304)
  assert.equal(second.body, '')
})
