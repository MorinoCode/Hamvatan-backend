import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// درخواست دسته‌ای تبلیغ: یک صفحه چند AdSlot دارد و باید همه را با یک
// GET /api/ads بگیرد (بدون N+1). مسیر تک‌جایگاهی هم باید مثل قبل `Ad[]` بدهد.

const codeA = 'board-test-a'
const codeB = 'board-test-b'
let app
let advertiserId
let campaignId
let placementAId
let placementBId

async function createCreative(title) {
  const { rows } = await query(
    `INSERT INTO ad_creatives (campaign_id, type, title, sponsor, target_url)
     VALUES ($1, 'banner', $2, 'حامی آزمون', 'https://example.test/ad')
     RETURNING id`,
    [campaignId, title],
  )
  return rows[0].id
}

before(async () => {
  app = await buildApp({ logger: false })

  const { rows: advertiser } = await query(
    "INSERT INTO advertisers (name) VALUES ('آزمون درخواست دسته‌ای') RETURNING id",
  )
  advertiserId = advertiser[0].id

  const { rows: campaign } = await query(
    `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at)
     VALUES ($1, 'کمپین دسته‌ای', 'active', now() - interval '1 hour', now() + interval '1 day')
     RETURNING id`,
    [advertiserId],
  )
  campaignId = campaign[0].id

  const { rows: placements } = await query(
    `INSERT INTO ad_placements (code, label_fa, max_items)
     VALUES ($1, 'جایگاه آزمون الف', 1), ($2, 'جایگاه آزمون ب', 2)
     ON CONFLICT (code) DO UPDATE SET is_active = true, max_items = EXCLUDED.max_items
     RETURNING id, code`,
    [codeA, codeB],
  )
  placementAId = placements.find((row) => row.code === codeA).id
  placementBId = placements.find((row) => row.code === codeB).id

  // جایگاه الف دو آگهی دارد ولی max_items=1 است؛ جایگاه ب یک آگهی.
  const firstA = await createCreative('آگهی الف ۱')
  const secondA = await createCreative('آگهی الف ۲')
  const firstB = await createCreative('آگهی ب ۱')

  for (const [creativeId, placementId] of [
    [firstA, placementAId],
    [secondA, placementAId],
    [firstB, placementBId],
  ]) {
    await query(
      'INSERT INTO ad_creative_placements (creative_id, placement_id) VALUES ($1, $2)',
      [creativeId, placementId],
    )
  }
})

after(async () => {
  await query(
    'DELETE FROM ad_creatives WHERE campaign_id = $1',
    [campaignId],
  )
  await query('DELETE FROM ad_campaigns WHERE id = $1', [campaignId])
  await query('DELETE FROM advertisers WHERE id = $1', [advertiserId])
  await query('DELETE FROM ad_placements WHERE code = ANY($1::text[])', [[codeA, codeB]])
  await app.close()
  await closePool()
})

test('مسیر تک‌جایگاهی همان Ad[] قبلی است و سقف max_items را نگه می‌دارد', async () => {
  const response = await app.inject({ method: 'GET', url: `/api/ads?placement=${codeA}` })
  assert.equal(response.statusCode, 200, response.body)
  assert.ok(Array.isArray(response.json()))
  assert.equal(response.json().length, 1)
  assert.equal(response.headers['cache-control'], 'no-cache')
})

test('?placements=a,b یک پاسخ برای چند جایگاه می‌دهد و جایگاه خالی هم کلید دارد', async () => {
  const response = await app.inject({
    method: 'GET',
    url: `/api/ads?placements=${codeA},${codeB},board-test-missing`,
  })
  assert.equal(response.statusCode, 200, response.body)

  const board = response.json()
  assert.ok(!Array.isArray(board), 'پاسخ دسته‌ای باید شیء باشد نه آرایه')
  assert.equal(board[codeA].length, 1, 'max_items جایگاه الف = ۱')
  assert.equal(board[codeB].length, 1)
  assert.deepEqual(board['board-test-missing'], [], 'جایگاه بدون آگهی آرایهٔ خالی می‌گیرد')
  assert.equal(board[codeA][0].placement, codeA)
  assert.equal(board[codeB][0].placement, codeB)
})

test('بدون پارامتر، همهٔ جایگاه‌های فعال در یک پاسخ می‌آیند', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/ads' })
  assert.equal(response.statusCode, 200, response.body)

  const board = response.json()
  assert.ok(Array.isArray(board[codeA]))
  assert.ok(Array.isArray(board[codeB]))
  assert.equal(board[codeA].length, 1)
})

test('limit دسته‌ای روی هر جایگاه اعمال می‌شود', async () => {
  const response = await app.inject({
    method: 'GET',
    url: `/api/ads?placements=${codeB}&limit=1`,
  })
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.json()[codeB].length, 1)
})

test('جایگاه نامعتبر یا فهرست خالی ۴۲۲ با خطای همان فیلد می‌دهد', async () => {
  const invalid = await app.inject({ method: 'GET', url: '/api/ads?placements=Bad_Code' })
  assert.equal(invalid.statusCode, 422)
  assert.ok(invalid.json().fields?.placements)

  const empty = await app.inject({ method: 'GET', url: '/api/ads?placements=,' })
  assert.equal(empty.statusCode, 422)

  const tooMany = await app.inject({
    method: 'GET',
    url: `/api/ads?placements=${Array.from({ length: 25 }, (_, index) => `p-${index}`).join(',')}`,
  })
  assert.equal(tooMany.statusCode, 422)
})

test('جایگاه ناشناخته در مسیر تک‌جایگاهی هنوز ۴۰۴ است', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/ads?placement=board-test-missing' })
  assert.equal(response.statusCode, 404)
})

test('جایگاه خاموش‌شده در پنل null می‌گیرد تا سایت قابش را کامل پنهان کند', async () => {
  await query('UPDATE ad_placements SET is_active = false WHERE code = $1', [codeB])
  try {
    const response = await app.inject({
      method: 'GET',
      url: `/api/ads?placements=${codeA},${codeB},board-test-missing`,
    })
    assert.equal(response.statusCode, 200, response.body)
    const board = response.json()
    assert.equal(board[codeB], null, 'جایگاه خاموش null است، نه آرایهٔ خالی')
    assert.equal(board[codeA].length, 1)
    assert.deepEqual(board['board-test-missing'], [])

    const limited = await app.inject({ method: 'GET', url: `/api/ads?placements=${codeB}&limit=1` })
    assert.equal(limited.statusCode, 200, limited.body)
    assert.equal(limited.json()[codeB], null)

    const all = await app.inject({ method: 'GET', url: '/api/ads' })
    assert.equal(all.json()[codeB], null)
  } finally {
    await query('UPDATE ad_placements SET is_active = true WHERE code = $1', [codeB])
  }
})
