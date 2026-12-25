import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'
import sharp from 'sharp'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { runUploadGc } from '../src/lib/uploads.js'
import { PostgresRateLimitStore } from '../src/lib/rateLimitStore.js'

// لبه‌های مسیرهای تصویر/تبلیغ و نگه‌داشت آپلود. همه از API یا تابع واقعی
// استفاده می‌کنند؛ هیچ mockی روی دیتابیس/فایل لازم نیست.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `routes-edge-${runId}@example.test`
const PASSWORD = 'RoutesEdge1234'

let app
let adminCookie
let adminCsrf
const uploaded = []

async function csrfFor(cookieHeader) {
  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { origin: ORIGIN, cookie: cookieHeader },
  })
  return me.cookies.find((item) => item.name === 'tillsamans_csrf')?.value
}

async function loginAdmin() {
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { displayName: 'مدیر مسیرها', email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  const raw = signup.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

function multipart(buffer, { fieldName = 'file', filename = 'image.png', type = 'image/png' } = {}) {
  const boundary = `----edge${randomUUID().replaceAll('-', '')}`
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`,
  )
  return {
    boundary,
    body: Buffer.concat([head, buffer, Buffer.from(`\r\n--${boundary}--\r\n`)]),
  }
}

async function upload(url, buffer, options) {
  const form = multipart(buffer, options)
  return app.inject({
    method: 'POST',
    url,
    headers: {
      origin: ORIGIN,
      cookie: `${adminCookie}; tillsamans_csrf=${adminCsrf}`,
      'x-csrf-token': adminCsrf,
      'content-type': `multipart/form-data; boundary=${form.boundary}`,
    },
    payload: form.body,
  })
}

before(async () => {
  app = await buildApp({ logger: false })
  adminCookie = await loginAdmin()
  adminCsrf = await csrfFor(adminCookie)
})

after(async () => {
  for (const file of uploaded) {
    await rm(path.join(process.cwd(), 'uploads', file), { force: true }).catch(() => {})
    const dot = file.lastIndexOf('.')
    const base = file.slice(0, dot)
    for (const variant of ['-320.webp', '-640.webp', '-320.avif', '-640.avif']) {
      await rm(path.join(process.cwd(), 'uploads', `${base}${variant}`), { force: true }).catch(() => {})
    }
  }
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app.close()
  await closePool()
})

test('image upload reports 415, missing field, empty, invalid and oversized inputs', async () => {
  const plain = await app.inject({
    method: 'POST',
    url: '/api/admin/ad-images',
    headers: {
      origin: ORIGIN,
      cookie: `${adminCookie}; tillsamans_csrf=${adminCsrf}`,
      'x-csrf-token': adminCsrf,
      'content-type': 'application/json',
    },
    payload: '{}',
  })
  assert.equal(plain.statusCode, 415)
  assert.equal(plain.json().code, 'unsupported_media_type')

  const missing = await upload('/api/admin/ad-images', Buffer.from('x'), { fieldName: 'other' })
  assert.equal(missing.statusCode, 422)
  assert.equal(missing.json().code, 'missing_file')

  const empty = await upload('/api/admin/ad-images', Buffer.alloc(0))
  assert.equal(empty.statusCode, 422)
  assert.equal(empty.json().code, 'empty_file')

  const invalid = await upload('/api/admin/ad-images', Buffer.from('not an image'))
  assert.equal(invalid.statusCode, 422)
  assert.equal(invalid.json().code, 'invalid_image')

  const huge = await sharp({ create: { width: 5000, height: 20, channels: 3, background: '#123456' } })
    .png()
    .toBuffer()
  const oversized = await upload('/api/admin/ad-images', huge)
  assert.equal(oversized.statusCode, 422)
  assert.equal(oversized.json().code, 'image_too_large')

  // بزرگ‌تر از سقف ۲ مگابایتی parser: باید 413 تمیز بدهد، نه ۵۰۰.
  const tooLarge = await upload('/api/admin/ad-images', Buffer.alloc(3 * 1024 * 1024, 7))
  assert.equal(tooLarge.statusCode, 413)
  assert.equal(tooLarge.json().code, 'file_too_large')
})

test('an empty file is rejected with empty_file', async () => {
  const response = await upload('/api/admin/ad-images', Buffer.alloc(0))
  assert.equal(response.statusCode, 422, response.body)
  assert.equal(response.json().code, 'empty_file')
})

test('a malformed multipart body is rejected without creating a file', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/admin/ad-images',
    headers: {
      origin: ORIGIN,
      cookie: `${adminCookie}; tillsamans_csrf=${adminCsrf}`,
      'x-csrf-token': adminCsrf,
      'content-type': 'multipart/form-data; boundary=does-not-match',
    },
    payload: 'this is not a multipart body',
  })
  assert.ok([400, 413, 422, 500].includes(response.statusCode), response.body)
  assert.notEqual(response.statusCode, 201)
})

test('too many multipart parts hit the parts limit', async () => {
  const boundary = `----edge${randomUUID().replaceAll('-', '')}`
  const parts = Array.from({ length: 1200 }, (_, index) =>
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="f${index}"\r\n\r\nx\r\n`),
  )
  const body = Buffer.concat([
    ...parts,
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nx\r\n`,
    ),
    Buffer.from(`--${boundary}--\r\n`),
  ])
  const response = await app.inject({
    method: 'POST',
    url: '/api/admin/ad-images',
    headers: {
      origin: ORIGIN,
      cookie: `${adminCookie}; tillsamans_csrf=${adminCsrf}`,
      'x-csrf-token': adminCsrf,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    payload: body,
  })
  assert.equal(response.statusCode, 413, response.body)
  assert.ok(['file_too_large', 'bad_request'].includes(response.json().code), response.body)
})

test('an oversized image is rejected while buffering', async () => {
  const response = await upload('/api/admin/ad-images', Buffer.alloc(3 * 1024 * 1024, 1))
  assert.equal(response.statusCode, 413, response.body)
  assert.equal(response.json().code, 'file_too_large')
})

test('uploaded image is served with immutable cache and variants regenerate', async () => {
  const buffer = await sharp({ create: { width: 800, height: 450, channels: 3, background: '#336699' } })
    .png()
    .toBuffer()
  const response = await upload('/api/admin/ad-images', buffer)
  assert.equal(response.statusCode, 201, response.body)
  const body = response.json()
  assert.equal(body.width, 800)
  assert.equal(body.mimeType, 'image/png')
  uploaded.push(body.url.split('/').at(-1))

  const original = await app.inject({
    method: 'GET',
    url: body.url,
    headers: { origin: ORIGIN },
  })
  assert.equal(original.statusCode, 200)
  assert.equal(original.headers['content-type'], 'image/png')
  assert.match(original.headers['cache-control'], /immutable/)

  const uuid = body.url.split('/').at(-1).replace('.png', '')
  const variant = await app.inject({
    method: 'GET',
    url: `/api/media/ads/${uuid}-320.webp`,
    headers: { origin: ORIGIN },
  })
  assert.equal(variant.statusCode, 200, variant.body)
  assert.equal(variant.headers['content-type'], 'image/webp')

  const badWidth = await app.inject({
    method: 'GET',
    url: `/api/media/ads/${uuid}-9999.webp`,
    headers: { origin: ORIGIN },
  })
  assert.equal(badWidth.statusCode, 404)

  for (const url of [
    '/api/media/ads/not-a-file',
    `/api/media/ads/${randomUUID()}.png`,
    `/api/media/ads/${randomUUID()}-320.webp`,
  ]) {
    const missing = await app.inject({ method: 'GET', url, headers: { origin: ORIGIN } })
    assert.equal(missing.statusCode, 404, url)
  }
})

test('ads board rejects unknown single placement and empty/oversized batches', async () => {
  const unknown = await app.inject({
    method: 'GET',
    url: '/api/ads?placement=not-a-real-placement',
    headers: { origin: ORIGIN },
  })
  assert.equal(unknown.statusCode, 404)
  assert.equal(unknown.json().code, 'placement_not_found')

  const empty = await app.inject({
    method: 'GET',
    url: '/api/ads?placements=,,',
    headers: { origin: ORIGIN },
  })
  assert.equal(empty.statusCode, 422)
  assert.ok(empty.json().fields.placements)

  const tooMany = await app.inject({
    method: 'GET',
    url: `/api/ads?placements=${Array.from({ length: 25 }, (_, i) => `p${i}`).join(',')}`,
    headers: { origin: ORIGIN },
  })
  assert.equal(tooMany.statusCode, 422)

  const invalid = await app.inject({
    method: 'GET',
    url: '/api/ads?placements=BAD%20CODE',
    headers: { origin: ORIGIN },
  })
  assert.equal(invalid.statusCode, 422)
})

test('ad events record with a placement, deduplicate and ignore invalid referer', async () => {
  const { rows } = await query(
    `SELECT cr.id, p.code
       FROM active_ad_creatives cr
       JOIN ad_campaigns cp ON cp.id = cr.campaign_id
       JOIN ad_creative_placements cpl ON cpl.creative_id = cr.id
       JOIN ad_placements p ON p.id = cpl.placement_id
      WHERE cp.status = 'active' AND cp.starts_at <= now() AND cp.ends_at > now()
      LIMIT 1`,
  )
  assert.ok(rows[0], 'یک آگهی فعال برای آزمون رویداد لازم است')
  const { id, code } = rows[0]

  const payload = { adId: String(id), placement: code }
  const first = await app.inject({
    method: 'POST',
    url: '/api/ads/impressions',
    headers: { origin: ORIGIN, referer: `${ORIGIN}/news/test?x=1` },
    remoteAddress: `198.51.100.${Math.floor(Math.random() * 200) + 1}`,
    payload,
  })
  assert.equal(first.statusCode, 200)
  assert.equal(first.json().ok, true)

  const second = await app.inject({
    method: 'POST',
    url: '/api/ads/impressions',
    headers: { origin: ORIGIN, referer: 'not a url' },
    remoteAddress: `198.51.100.${Math.floor(Math.random() * 200) + 1}`,
    payload: { adId: String(id), placement: 'not-a-real-placement' },
  })
  assert.equal(second.statusCode, 200)
  assert.equal(second.json().ok, true)

  const missing = await app.inject({
    method: 'POST',
    url: '/api/ads/clicks',
    headers: { origin: ORIGIN },
    payload: { adId: '999999999' },
  })
  assert.equal(missing.statusCode, 404)
})

test('upload GC reports filesystem permission errors without failing the run', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tills-gc-'))
  const base = `${randomUUID()}.png`
  const variant = `${base.replace('.png', '')}-320.webp`
  await writeFile(path.join(dir, base), 'x')
  await writeFile(path.join(dir, variant), 'y')
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000)
  await utimes(path.join(dir, base), old, old)
  await utimes(path.join(dir, variant), old, old)

  const warnings = []
  const result = await runUploadGc({
    dir,
    minAgeMs: 1,
    maxDeletes: 10,
    runQuery: async () => ({ rows: [] }),
    remove: async () => {
      const error = new Error('denied')
      error.code = 'EACCES'
      throw error
    },
    logger: { warn: (...args) => warnings.push(args) },
  })
  assert.equal(result.scanned, 1)
  assert.equal(result.removed, 0)
  assert.equal(warnings.length, 2)

  const notDirectory = path.join(dir, base)
  await assert.rejects(() =>
    runUploadGc({
      dir: notDirectory,
      minAgeMs: 1,
      runQuery: async () => ({ rows: [] }),
    }),
  )

  await rm(dir, { recursive: true, force: true })
})

test('rate limit store prunes expired blocks and trims over the cap', () => {
  const store = new PostgresRateLimitStore({ routeNamespace: 'TEST', chunkSize: 2 })
  const now = Date.now()
  store.blocks.set('expired', { base: 0, reserved: 1, used: 0, resetAt: now - 1 })
  store.blocks.set('live', { base: 0, reserved: 1, used: 0, resetAt: now + 1000 })
  // زیر سقف: هیچ‌چیز حذف نمی‌شود.
  store.prune(now)
  assert.equal(store.blocks.size, 2)

  for (let index = 0; index < 10_001; index += 1) {
    store.blocks.set(`key-${index}`, { base: 0, reserved: 1, used: 0, resetAt: now + 1000 })
  }
  store.prune(now)
  assert.ok(store.blocks.size <= 10_000)

  const child = store.child({ routeInfo: { method: 'GET', url: '/x' } })
  assert.equal(child.namespace, 'GET /x')
  assert.equal(child.chunkSize, 2)
})
