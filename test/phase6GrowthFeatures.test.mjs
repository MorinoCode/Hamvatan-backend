import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { buildApp } from '../src/app.js'
import { query } from '../src/db/pool.js'
import { remindExpiringListings } from '../src/lib/listingReminders.js'
import { renderNotification } from '../src/lib/outboxTemplates.js'

let app
const createdUserIds = []
const createdJobIds = []
const createdOutboxEmails = []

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
  if (createdOutboxEmails.length) {
    await query('DELETE FROM notification_outbox WHERE recipient = ANY($1::text[])', [createdOutboxEmails])
  }
  if (createdJobIds.length) {
    await query('DELETE FROM job_ads WHERE id = ANY($1::bigint[])', [createdJobIds])
  }
  if (createdUserIds.length) {
    await query('DELETE FROM users WHERE id = ANY($1::bigint[])', [createdUserIds])
  }
  await app.close()
})

test('شمارنده بازدید آگهی، یادآوری پیش از انقضا و پکیج‌های تبلیغات (/api/ads/packages) کامل کار می‌کنند', async () => {
  const email = `phase6-${Date.now()}@example.test`
  createdOutboxEmails.push(email)

  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    payload: { email, password: 'Phase6Strong#Password99' },
  })
  assert.equal(signup.statusCode, 201)
  const userId = signup.json().user.id
  createdUserIds.push(userId)
  const headers = authHeaders(signup)

  const { rows: jc } = await query('SELECT id FROM job_categories WHERE is_active LIMIT 1')
  const slug = `phase6-job-${Date.now()}`
  const { rows: inserted } = await query(
    `INSERT INTO job_ads
       (slug, category_id, title, description, employment_type, company_name, contact_email, status, published_at, expires_at, user_id)
     VALUES ($1, $2, 'توسعه‌دهنده وب تست فاز ۶', 'توضیحات کامل آگهی کاری برای تست بازدید و یادآوری انقضا', 'full_time', 'شرکت تست', $3, 'active', now() - interval '1 day', now() + interval '2 days', $4)
     RETURNING id`,
    [slug, jc[0].id, email, userId],
  )
  createdJobIds.push(inserted[0].id)

  // ۱) ثبت بازدید و بررسی viewsCount در /api/my/listings
  const view1 = await app.inject({ method: 'POST', url: `/api/jobs/${slug}/view` })
  assert.equal(view1.statusCode, 204)
  const view2 = await app.inject({ method: 'POST', url: `/api/jobs/${slug}/view` })
  assert.equal(view2.statusCode, 204)

  const myListings = await app.inject({
    method: 'GET',
    url: '/api/my/listings',
    headers: { cookie: headers.cookie },
  })
  assert.equal(myListings.statusCode, 200)
  const owned = myListings.json().items.find((item) => item.slug === slug)
  assert.equal(owned.viewsCount, 2)

  // ۲) یادآوری پیش از انقضا فقط یک بار صف‌گذاری می‌کند
  const firstRun = await remindExpiringListings({ daysAhead: 3, logger: { info() {} } })
  assert.ok(firstRun.remindedJobs >= 1)

  const { rows: outboxRows } = await query(
    "SELECT template, payload FROM notification_outbox WHERE recipient = $1 AND template = 'listing_expiring_soon'",
    [email],
  )
  assert.equal(outboxRows.length, 1)
  const rendered = renderNotification(outboxRows[0])
  assert.match(rendered.subject, /منقضی/)

  // اجرای مجدد نباید ایمیل تکراری بسازد
  const secondRun = await remindExpiringListings({ daysAhead: 3, logger: { info() {} } })
  assert.equal(secondRun.remindedJobs, 0)

  // ۳) پکیج‌ها و ظرفیت جایگاه‌های تبلیغات عمومی (قیمت واقعی از دیتابیس، بدون هاردکد)
  const pkgsRes = await app.inject({ method: 'GET', url: '/api/ads/packages' })
  assert.equal(pkgsRes.statusCode, 200, pkgsRes.body)
  assert.equal(pkgsRes.headers['cache-control'], 'no-cache')
  const pkgs = pkgsRes.json()
  assert.equal(pkgs.currency, 'SEK')
  assert.ok(Array.isArray(pkgs.items) && pkgs.items.length > 0)
  const hero = pkgs.items.find((p) => p.code === 'home-hero')
  assert.ok(hero)
  assert.equal(hero.tier, 'premium')
  assert.ok(hero.weeklyPriceSek > 0)
  assert.ok(hero.monthlyPriceSek > 0)
  assert.equal(typeof hero.availableSlots, 'number')

  // تغییر قیمت در دیتابیس باید بلافاصله در /api/ads/packages بازتاب پیدا کند
  await query("UPDATE ad_placements SET base_price = 2250, monthly_price = 7500 WHERE code = 'home-hero'")
  const updatedRes = await app.inject({ method: 'GET', url: '/api/ads/packages' })
  assert.equal(updatedRes.statusCode, 200)
  const updatedHero = updatedRes.json().items.find((p) => p.code === 'home-hero')
  assert.equal(updatedHero.weeklyPriceSek, 2250)
  assert.equal(updatedHero.monthlyPriceSek, 7500)
})
