import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// صف بازبینی: فیلتر «تکراری‌ها» و شمارنده‌های صف مستقل از فیلترها.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const marker = `QueueUX ${runId}`
const adminEmail = `queue-admin-${runId}@example.test`
const password = 'QueueAdmin123!'

let app
let adminCookie

async function submit({ contactEmail, title, placementCode = 'home-hero' }) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/ad-requests',
    headers: { origin: ORIGIN },
    payload: {
      advertiserName: marker,
      contactName: 'آزمون صف',
      contactEmail,
      placementCode,
      type: 'banner',
      title,
      targetUrl: `https://example.test/${runId}`,
      imageUrl: 'https://example.test/banner.png',
      imageWidth: 1200,
      imageHeight: 300,
    },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json()
}

async function list(qs) {
  return app.inject({
    method: 'GET',
    url: `/api/admin/ad-requests?q=${encodeURIComponent(marker)}${qs}`,
    cookies: { tillsamans_sid: adminCookie },
  })
}

before(async () => {
  app = await buildApp({ logger: false })
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { displayName: 'مدیر صف', email: adminEmail, password },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  adminCookie = signup.cookies.find((cookie) => cookie.name === 'tillsamans_sid')?.value
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [adminEmail])

  const duplicateEmail = `queue-dup-${runId}@example.test`
  await submit({ contactEmail: duplicateEmail, title: `اول ${runId}` })
  await submit({ contactEmail: duplicateEmail, title: `دوم ${runId}` })
  await submit({ contactEmail: `queue-single-${runId}@example.test`, title: `سوم ${runId}` })
})

after(async () => {
  await query('DELETE FROM ad_requests WHERE advertiser_name = $1', [marker])
  await query('DELETE FROM users WHERE email = $1', [adminEmail])
  await app.close()
  await closePool()
})

test('the queue can be filtered to duplicate-flagged requests and reports its size', async () => {
  const only = await list('&duplicates=only')
  assert.equal(only.statusCode, 200, only.body)
  const onlyBody = only.json()
  assert.equal(onlyBody.total, 1, 'فقط درخواست علامت‌خورده برمی‌گردد')
  assert.ok(onlyBody.items[0].duplicateOf, 'فیلد duplicateOf در پاسخ پنل هست')

  const exclude = await list('&duplicates=exclude')
  assert.equal(exclude.statusCode, 200, exclude.body)
  assert.equal(exclude.json().total, 2)
  for (const item of exclude.json().items) assert.equal(item.duplicateOf, null)

  const summary = onlyBody.summary
  assert.equal(typeof summary.pending, 'number')
  assert.equal(typeof summary.needsInfo, 'number')
  assert.ok(summary.duplicates >= 1, 'شمارنده تکراری‌ها مستقل از فیلتر است')

  const all = await list('')
  assert.equal(all.json().summary.duplicates, summary.duplicates, 'شمارنده با فیلتر تغییر نمی‌کند')
})

test('an unknown duplicates filter value is rejected with 422, not 500', async () => {
  const response = await list('&duplicates=maybe')
  assert.equal(response.statusCode, 422)
  const body = response.json()
  assert.equal(body.code, 'invalid_query')
  assert.equal(body.fields.duplicates, 'Invalid option: expected one of "only"|"exclude"')
  assert.equal(body.message.includes('at '), false, 'هیچ stack در پاسخ نیست')
})
