import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// پیش‌بینی ظرفیت جایگاه: یک کمپین فعال در بازه مشخص باید روزهای اشغال‌شده را
// نشان بدهد، و بازه نامعتبر باید ۴۲۲ تمیز بگیرد (نه ۵۰۰).

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const adminEmail = `capacity-admin-${runId}@example.test`
const password = 'CapacityAdmin123!'

const FROM = '2030-02-01'
const TO = '2030-02-05'

let app
let adminCookie
let campaignId
let advertiserId

before(async () => {
  app = await buildApp({ logger: false })

  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { displayName: 'مدیر ظرفیت', email: adminEmail, password },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  adminCookie = signup.cookies.find((cookie) => cookie.name === 'tillsamans_sid')?.value
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [adminEmail])

  const advertiser = await query(
    'INSERT INTO advertisers (name, contact_email) VALUES ($1, $2) RETURNING id',
    [`Capacity ${runId}`, `capacity-${runId}@example.test`],
  )
  advertiserId = advertiser.rows[0].id

  const campaign = await query(
    `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at)
     VALUES ($1, $2, 'active', $3::timestamptz, $4::timestamptz)
     RETURNING id`,
    [advertiserId, `Capacity campaign ${runId}`, '2030-02-01T00:00:00Z', '2030-02-04T00:00:00Z'],
  )
  campaignId = campaign.rows[0].id

  const creative = await query(
    `INSERT INTO ad_creatives (campaign_id, type, title, target_url, is_active)
     VALUES ($1, 'text_link', $2, 'https://example.test/capacity', true)
     RETURNING id`,
    [campaignId, `Capacity creative ${runId}`],
  )
  await query(
    `INSERT INTO ad_creative_placements (creative_id, placement_id)
     SELECT $1, id FROM ad_placements WHERE code = 'home-hero'`,
    [creative.rows[0].id],
  )
})

after(async () => {
  if (campaignId) await query('DELETE FROM ad_campaigns WHERE id = $1', [campaignId])
  if (advertiserId) await query('DELETE FROM advertisers WHERE id = $1', [advertiserId])
  await query('DELETE FROM users WHERE email = $1', [adminEmail])
  await app.close()
  await closePool()
})

async function capacity(qs) {
  return app.inject({
    method: 'GET',
    url: `/api/admin/placements/capacity${qs}`,
    cookies: { tillsamans_sid: adminCookie },
  })
}

test('capacity forecast reports booked and full days for the requested range', async () => {
  const response = await capacity(`?from=${FROM}&to=${TO}`)
  assert.equal(response.statusCode, 200, response.body)

  const body = response.json()
  assert.equal(body.from, FROM)
  assert.equal(body.to, TO)
  assert.equal(body.days, 5)

  const placement = body.placements.find((item) => item.code === 'home-hero')
  assert.ok(placement, 'جایگاه home-hero در پاسخ هست')
  assert.equal(placement.maxItems, 1)
  assert.equal(placement.days.length, 5)
  assert.ok(placement.peakBooked >= 1, 'کمپین فعال در بازه دیده می‌شود')
  assert.ok(placement.fullDays >= 3, 'سه روز ابتدایی پر است')

  for (const day of placement.days.slice(0, 3)) {
    assert.ok(day.booked >= 1, `روز ${day.date} اشغال دارد`)
    assert.equal(day.full, day.booked >= placement.maxItems)
  }
  for (const day of placement.days.slice(3)) {
    assert.equal(day.booked, 0, `روز ${day.date} خالی است`)
    assert.equal(day.full, false)
  }
})

test('a custom capacity range returns exactly that window', async () => {
  const response = await capacity('?from=2030-02-02&to=2030-02-03')
  assert.equal(response.statusCode, 200, response.body)

  const body = response.json()
  assert.equal(body.from, '2030-02-02')
  assert.equal(body.to, '2030-02-03')
  assert.equal(body.days, 2)

  const placement = body.placements.find((item) => item.code === 'home-hero')
  assert.deepEqual(
    placement.days.map((day) => day.date),
    ['2030-02-02', '2030-02-03'],
  )
  for (const day of placement.days) {
    assert.equal(day.booked, 1)
    assert.equal(day.full, true)
  }
})

test('an invalid capacity range is rejected with 422 instead of 500', async () => {
  const reversed = await capacity('?from=2030-02-05&to=2030-02-01')
  assert.equal(reversed.statusCode, 422)
  assert.equal(reversed.json().code, 'validation_failed')
  assert.equal(Boolean(reversed.json().fields.to), true)

  const impossibleDate = await capacity('?from=2030-13-99&to=2030-02-01')
  assert.equal(impossibleDate.statusCode, 422)
  assert.equal(Boolean(impossibleDate.json().fields.from), true)

  const tooLong = await capacity('?from=2030-01-01&to=2030-12-31')
  assert.equal(tooLong.statusCode, 422)
  assert.equal(Boolean(tooLong.json().fields.to), true)

  // هیچ پاسخی stack ندارد.
  for (const body of [reversed.json(), impossibleDate.json(), tooLong.json()]) {
    assert.equal(JSON.stringify(body).includes('at '), false)
  }
})
