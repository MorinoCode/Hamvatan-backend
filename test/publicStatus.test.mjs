import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool } from '../src/db/pool.js'

// مسیر پیگیری عمومی با توکن bearer کار می‌کند؛ باید در برابر شمارش/سوءاستفاده
// محدود باشد و خطای ورودی بد تمیز (۴۰۴/۴۲۹) برگرداند، نه ۵۰۰.

let app

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await app.close()
  await closePool()
})

test('a malformed status token is a clean 404', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/ad-requests/status/not-a-token' })
  assert.equal(response.statusCode, 404)
  assert.equal(response.json().code, 'not_found')
})

test('the public status route is rate limited and returns 429 without a stack', async () => {
  const token = randomUUID()
  const statuses = []
  // IP مستقل تا سهمیه‌ی تست قبلی روی همین مسیر در شمارش نیاید.
  const remoteAddress = '203.0.113.7'
  for (let i = 0; i < 31; i += 1) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/ad-requests/status/${token}`,
      remoteAddress,
    })
    statuses.push(response.statusCode)
    if (response.statusCode === 429) {
      const body = response.json()
      assert.equal(body.code, 'rate_limited')
      assert.equal(typeof body.message, 'string')
      assert.equal(JSON.stringify(body).includes('at '), false, 'هیچ stack در پاسخ نیست')
      break
    }
  }

  assert.equal(statuses.filter((status) => status === 404).length, 30, '۳۰ درخواست اول ۴۰۴ می‌گیرند')
  assert.equal(statuses.at(-1), 429, 'درخواست اضافه با ۴۲۹ محدود می‌شود')
})
