import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { buildApp } from '../src/app.js'
import { query } from '../src/db/pool.js'

let app
const createdUserIds = []
const createdCompanyIds = []

function authHeaders(res) {
  const header = res.headers['set-cookie']
  const list = Array.isArray(header) ? header : header ? [header] : []
  const pairs = list.map((c) => c.split(';')[0])
  const csrfPair = pairs.find((p) => p.startsWith('tillsamans_csrf='))
  const csrf = csrfPair ? decodeURIComponent(csrfPair.split('=').slice(1).join('=')) : ''
  return { cookie: pairs.join('; '), 'x-csrf-token': csrf }
}

before(async () => {
  app = await buildApp()
})

after(async () => {
  if (createdCompanyIds.length) {
    await query('DELETE FROM companies WHERE id = ANY($1::bigint[])', [createdCompanyIds])
  }
  if (createdUserIds.length) {
    await query('DELETE FROM users WHERE id = ANY($1::bigint[])', [createdUserIds])
  }
  await app.close()
})

test('POST /api/businesses ثبت کسب‌وکار توسط کاربر + فیلدهای تکمیلی و بوکمارک (/api/bookmarks) کامل کار می‌کنند', async () => {
  const email = `biz-bm-${Date.now()}@example.test`
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    payload: { email, password: 'StrongBiz#Password98' },
  })
  assert.equal(signup.statusCode, 201)
  const userId = signup.json().user.id
  createdUserIds.push(userId)
  const headers = authHeaders(signup)

  const { rows: cats } = await query('SELECT slug FROM business_categories WHERE is_active LIMIT 1')
  const { rows: cities } = await query('SELECT slug FROM locations WHERE is_active LIMIT 1')
  const categorySlug = cats[0].slug
  const citySlug = cities[0].slug

  // ۱) مهمان نمی‌تواند کسب‌وکار ثبت کند
  const guestPost = await app.inject({
    method: 'POST',
    url: '/api/businesses',
    payload: { name: 'رستوران تست', categorySlug, description: 'توضیحات تست کسب‌وکار', contactEmail: email },
  })
  assert.equal(guestPost.statusCode, 401)

  // ۲) کاربر واردشده کسب‌وکار با آدرس، نقشه، ساعات کاری و اینستاگرام/تلگرام ثبت می‌کند
  const submit = await app.inject({
    method: 'POST',
    url: '/api/businesses',
    headers,
    payload: {
      name: 'رستوران ایرانی هم‌وطن',
      categorySlug,
      citySlug,
      tagline: 'غذاهای اصیل ایرانی در استکهلم',
      description: 'توضیحات کامل رستوران ایرانی با منوی تازه و فضای خانوادگی.',
      contactEmail: email,
      contactPhone: '+46701234567',
      websiteUrl: 'https://example.se/restaurant',
      address: 'Sveavägen 42, Stockholm',
      mapsUrl: 'https://maps.google.com/?q=Sveavagen+42+Stockholm',
      openingHours: 'دوشنبه تا یکشنبه ۱۱ تا ۲۲',
      instagramUrl: 'https://instagram.com/hamvatan_test',
      telegramUrl: 'https://t.me/hamvatan_test',
    },
  })
  assert.equal(submit.statusCode, 201, submit.body)
  const created = submit.json()
  createdCompanyIds.push(created.id)
  assert.equal(created.status, 'pending_review')

  // پیش از تأیید ادمین در مسیر عمومی ۴۰۴ است
  const hiddenRes = await app.inject({ method: 'GET', url: `/api/businesses/${created.slug}` })
  assert.equal(hiddenRes.statusCode, 404)

  // پس از انتشار در دیتابیس، فیلدهای تکمیلی در صفحه جزئیات برمی‌گردند
  await query("UPDATE companies SET is_published = true, published_at = now(), submission_status = 'approved' WHERE id = $1", [
    created.id,
  ])
  const detail = await app.inject({ method: 'GET', url: `/api/businesses/${created.slug}` })
  assert.equal(detail.statusCode, 200, detail.body)
  const biz = detail.json()
  assert.equal(biz.address, 'Sveavägen 42, Stockholm')
  assert.equal(biz.mapsUrl, 'https://maps.google.com/?q=Sveavagen+42+Stockholm')
  assert.equal(biz.openingHours, 'دوشنبه تا یکشنبه ۱۱ تا ۲۲')
  assert.equal(biz.instagramUrl, 'https://instagram.com/hamvatan_test')
  assert.equal(biz.telegramUrl, 'https://t.me/hamvatan_test')

  // ۳) ذخیره (Bookmark)، فهرست، خروجی GDPR و حذف بوکمارک
  const saveBm = await app.inject({
    method: 'POST',
    url: '/api/bookmarks',
    headers,
    payload: { targetType: 'business', targetId: created.id },
  })
  assert.equal(saveBm.statusCode, 201, saveBm.body)

  const listBm = await app.inject({ method: 'GET', url: '/api/bookmarks', headers: { cookie: headers.cookie } })
  assert.equal(listBm.statusCode, 200)
  assert.equal(listBm.json().items.length, 1)
  assert.equal(listBm.json().items[0].slug, created.slug)

  const exp = await app.inject({ method: 'GET', url: '/api/auth/export', headers: { cookie: headers.cookie } })
  assert.equal(exp.statusCode, 200)
  assert.equal(exp.json().bookmarks.length, 1)

  const delBm = await app.inject({
    method: 'DELETE',
    url: `/api/bookmarks/business/${created.id}`,
    headers,
  })
  assert.equal(delBm.statusCode, 200)
  assert.equal(delBm.json().removed, true)
})
