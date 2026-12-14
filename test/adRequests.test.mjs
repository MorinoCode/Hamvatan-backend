import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// ثبت عمومی: درخواست مشابه همان فرستنده در همان جایگاه باید علامت تکراری بخورد،
// ولی ردیف تازه باز هم ساخته شود (تصمیم نهایی با بازبین است).

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const email = `duplicate-${runId}@example.test`
const otherEmail = `other-${runId}@example.test`

let app

async function submit({ contactEmail, placementCode = 'home-hero', title }) {
  return app.inject({
    method: 'POST',
    url: '/api/ad-requests',
    headers: { origin: ORIGIN },
    payload: {
      advertiserName: `Dup ${runId}`,
      contactName: 'آزمون تکراری',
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
}

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await query('DELETE FROM ad_requests WHERE advertiser_name = $1', [`Dup ${runId}`])
  await app.close()
  await closePool()
})

test('control and invisible characters are stripped before validation and storage', async () => {
  const dirtyEmail = `dirty-${runId}\u0000@example.test`
  const response = await app.inject({
    method: 'POST',
    url: '/api/ad-requests',
    headers: { origin: ORIGIN },
    payload: {
      advertiserName: `Dup ${runId}\u200B\u0085`,
      contactName: 'آزمون\u0000پاک‌سازی',
      contactEmail: dirtyEmail,
      placementCode: 'home-hero',
      type: 'banner',
      title: `عنوان\u200Eآزمون ${runId}`,
      targetUrl: `https://example.test/${runId}\u0000x`,
      imageUrl: `https://example.test/${runId}\u0085.png`,
      imageWidth: 1200,
      imageHeight: 300,
    },
  })

  assert.equal(response.statusCode, 201, response.body)
  const { rows } = await query(
    'SELECT advertiser_name, contact_name, contact_email, title, target_url, image_url\n       FROM ad_requests WHERE id = $1',
    [response.json().id],
  )
  const row = rows[0]
  assert.equal(row.advertiser_name, `Dup ${runId}`)
  assert.equal(row.contact_name, 'آزمونپاک‌سازی')
  assert.equal(row.contact_email, `dirty-${runId}@example.test`)
  assert.equal(row.title, `عنوانآزمون ${runId}`)
  assert.equal(row.target_url, `https://example.test/${runId}x`)
  assert.equal(row.image_url, `https://example.test/${runId}.png`)
})

test('a repeated submission is still stored but flagged with duplicate_of', async () => {
  const first = await submit({ contactEmail: email, title: `اولین ${runId}` })
  assert.equal(first.statusCode, 201, first.body)
  assert.equal(first.json().duplicate, false, 'اولین درخواست تکراری نیست')
  const firstId = first.json().id

  const second = await submit({ contactEmail: email, title: `دومین ${runId}` })
  assert.equal(second.statusCode, 201, second.body)
  assert.equal(second.json().duplicate, true, 'درخواست مشابه علامت تکراری می‌گیرد')

  const rows = await query(
    'SELECT id, duplicate_of, status FROM ad_requests WHERE id = ANY($1::bigint[]) ORDER BY id',
    [[firstId, second.json().id]],
  )
  assert.equal(rows.rowCount, 2, 'هر دو ردیف ثبت شده‌اند')
  assert.equal(String(rows.rows[1].duplicate_of), String(firstId))
  assert.equal(rows.rows[1].status, 'pending')

  // همان فرستنده در جایگاه دیگر تکراری نیست.
  const otherPlacement = await submit({
    contactEmail: email,
    placementCode: 'news-top',
    title: `جایگاه دیگر ${runId}`,
  })
  assert.equal(otherPlacement.statusCode, 201, otherPlacement.body)
  assert.equal(otherPlacement.json().duplicate, false)

  // فرستنده دیگر در همان جایگاه تکراری نیست.
  const otherSender = await submit({ contactEmail: otherEmail, title: `فرستنده دیگر ${runId}` })
  assert.equal(otherSender.statusCode, 201, otherSender.body)
  assert.equal(otherSender.json().duplicate, false)
})
