import assert from 'node:assert/strict'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool } from '../src/db/pool.js'
import { etagFor, matchesIfNoneMatch } from '../src/lib/conditionalGet.js'

// فشرده‌سازی + ETag/۳۰۴ روی HTTP واقعی (inject روی همان اپ production).
// مسیرهای تست فقط برای داشتن بدنه‌ی بزرگ‌تر از آستانه‌ی فشرده‌سازی‌اند؛
// مسیرهای واقعی (health) هم برای اطمینان از ترتیب هوک‌ها بررسی می‌شوند.

const largeBody = { items: Array.from({ length: 40 }, (_, index) => ({ id: index, title: `آگهی شماره ${index}` })) }

let app

before(async () => {
  app = await buildApp({ logger: false })
  app.get('/api/__cache-test/large', async () => largeBody)
  app.get('/api/__cache-test/small', async () => ({ ok: true }))
  app.get('/api/__cache-test/private', async (_request, reply) =>
    reply.header('Cache-Control', 'no-store').send({ secret: 'never-shared' }),
  )
  // مسیرهای واقعی مثل /auth/me هدر no-store را در onSend خود مسیر می‌گذارند؛
  // آن موقع این هوک زودتر اجرا شده است، پس شرط هویت هم لازم است.
  app.get('/api/__cache-test/me', async (request, reply) => {
    request.authUser = { id: '1' }
    reply.header('Cache-Control', 'no-store')
    return { me: true }
  })
  app.post('/api/__cache-test/write', async () => ({ ok: true }))
  app.get('/api/jobs/status/__probe/tok', async () => ({ status: 'pending' }))
  app.get('/api/classifieds/status/__probe/tok', async () => ({ status: 'pending' }))
  app.get('/api/my/__cache-probe', async () => ({ items: [] }))
  await app.ready()
})

after(async () => {
  await app.close()
  await closePool()
})

function decode(response) {
  const encoding = response.headers['content-encoding']
  if (encoding === 'gzip') return gunzipSync(response.rawPayload).toString('utf8')
  if (encoding === 'br') return brotliDecompressSync(response.rawPayload).toString('utf8')
  if (encoding === 'deflate') return response.rawPayload.toString('utf8')
  return response.body
}

test('پاسخ بزرگ با gzip و br فشرده می‌شود و Vary می‌گیرد', async () => {
  for (const [accept, expected] of [
    ['gzip', 'gzip'],
    ['br', 'br'],
  ]) {
    const response = await app.inject({
      method: 'GET',
      url: '/api/__cache-test/large',
      headers: { 'accept-encoding': accept },
    })

    assert.equal(response.statusCode, 200)
    assert.equal(response.headers['content-encoding'], expected)
    assert.match(String(response.headers.vary), /accept-encoding/i)
    assert.equal(typeof response.headers.etag, 'string')
    assert.deepEqual(JSON.parse(decode(response)), largeBody)

    if (expected === 'gzip') {
      assert.ok(
        response.rawPayload.length < Buffer.byteLength(JSON.stringify(largeBody)),
        'بدنه‌ی فشرده باید کوچک‌تر از JSON خام باشد',
      )
    }
  }
})

test('ETag با تغییر کدگذاری عوض نمی‌شود (هش روی محتوای اصلی)', async () => {
  const identity = await app.inject({
    method: 'GET',
    url: '/api/__cache-test/large',
    headers: { 'accept-encoding': 'identity' },
  })
  const gzipped = await app.inject({
    method: 'GET',
    url: '/api/__cache-test/large',
    headers: { 'accept-encoding': 'gzip' },
  })

  assert.equal(identity.headers['content-encoding'], undefined)
  assert.equal(identity.headers.etag, gzipped.headers.etag)
  assert.equal(identity.headers.etag, etagFor(JSON.stringify(largeBody)))
})

test('If-None-Match منطبق ۳۰۴ بدون بدنه برمی‌گرداند', async () => {
  const first = await app.inject({ method: 'GET', url: '/api/__cache-test/large' })
  const etag = String(first.headers.etag)
  assert.ok(etag)

  const revalidated = await app.inject({
    method: 'GET',
    url: '/api/__cache-test/large',
    headers: { 'if-none-match': etag, 'accept-encoding': 'gzip' },
  })

  assert.equal(revalidated.statusCode, 304)
  assert.equal(revalidated.headers.etag, etag)
  assert.equal(revalidated.headers['content-length'], undefined)
  assert.equal(revalidated.headers['content-encoding'], undefined)
  assert.equal(revalidated.rawPayload.length, 0)

  // مقایسه‌ی ضعیف: همان ETag بدون پیشوند W/ و فهرست چندتایی و `*` هم می‌گیرند.
  const strong = await app.inject({
    method: 'GET',
    url: '/api/__cache-test/large',
    headers: { 'if-none-match': `W/"stale", ${etag.slice(2)}` },
  })
  assert.equal(strong.statusCode, 304)

  const star = await app.inject({
    method: 'GET',
    url: '/api/__cache-test/large',
    headers: { 'if-none-match': '*' },
  })
  assert.equal(star.statusCode, 304)

  const other = await app.inject({
    method: 'GET',
    url: '/api/__cache-test/large',
    headers: { 'if-none-match': 'W/"other"' },
  })
  assert.equal(other.statusCode, 200)
  assert.deepEqual(JSON.parse(other.body), largeBody)
})

test('HEAD هم شرطی است و بدنه نمی‌فرستد', async () => {
  const first = await app.inject({ method: 'GET', url: '/api/__cache-test/large' })
  const revalidated = await app.inject({
    method: 'HEAD',
    url: '/api/__cache-test/large',
    headers: { 'if-none-match': String(first.headers.etag) },
  })
  assert.equal(revalidated.statusCode, 304)
  assert.equal(revalidated.rawPayload.length, 0)
})

test('پاسخ کوچک فشرده نمی‌شود ولی ETag دارد', async () => {
  const response = await app.inject({
    method: 'GET',
    url: '/api/__cache-test/small',
    headers: { 'accept-encoding': 'gzip' },
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['content-encoding'], undefined)
  assert.ok(response.headers.etag)

  const revalidated = await app.inject({
    method: 'GET',
    url: '/api/__cache-test/small',
    headers: { 'if-none-match': String(response.headers.etag) },
  })
  assert.equal(revalidated.statusCode, 304)
})

test('no-store نه ETag می‌گیرد نه ۳۰۴', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/__cache-test/private' })
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.headers.etag, undefined)

  const conditional = await app.inject({
    method: 'GET',
    url: '/api/__cache-test/private',
    headers: { 'if-none-match': '*' },
  })
  assert.equal(conditional.statusCode, 200)
  assert.deepEqual(JSON.parse(conditional.body), { secret: 'never-shared' })
})

test('پاسخ شخصی ETag نمی‌گیرد حتی اگر no-store در onSend مسیر ست شود', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/__cache-test/me' })
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.headers.etag, undefined)

  const conditional = await app.inject({
    method: 'GET',
    url: '/api/__cache-test/me',
    headers: { 'if-none-match': '*' },
  })
  assert.equal(conditional.statusCode, 200)
  assert.deepEqual(JSON.parse(conditional.body), { me: true })
})

test('نوشتن‌ها ETag یا ۳۰۴ نمی‌گیرند', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/__cache-test/write',
    headers: { 'if-none-match': '*', 'content-type': 'application/json' },
    payload: {},
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers.etag, undefined)
  assert.deepEqual(JSON.parse(response.body), { ok: true })
})

// مسیر واقعی با دیتابیس: بدنه‌ی عمومی پایدار است، پس ETag باید پایدار بماند و
// مرورگر ۳۰۴ بگیرد. (health عمداً ETag ناپایدار دارد: checkedAt/uptime هر
// درخواست عوض می‌شود و درست است که ۳۰۴ نگیرد.)
test('مسیر واقعی خبر: ETag پایدار و ۳۰۴', async () => {
  const first = await app.inject({
    method: 'GET',
    url: '/api/news?limit=5',
    headers: { 'accept-encoding': 'gzip' },
  })
  assert.equal(first.statusCode, 200)
  // دیتابیس توسعه خالی است و بدنه زیر آستانه‌ی ۵۱۲ بایتی می‌ماند، پس فشرده
  // نمی‌شود؛ همین قاعده در تست «پاسخ کوچک» بررسی شد.
  if (Buffer.byteLength(first.body) >= 512) {
    assert.equal(first.headers['content-encoding'], 'gzip')
    assert.match(String(first.headers.vary), /accept-encoding/i)
  }
  assert.ok(first.headers.etag)
  assert.match(String(first.headers['cache-control']), /public/)

  const second = await app.inject({ method: 'GET', url: '/api/news?limit=5' })
  assert.equal(second.headers.etag, first.headers.etag, 'محتوای یکسان باید همان ETag را بدهد')

  const revalidated = await app.inject({
    method: 'GET',
    url: '/api/news?limit=5',
    headers: { 'if-none-match': String(first.headers.etag) },
  })
  assert.equal(revalidated.statusCode, 304)
  assert.equal(revalidated.rawPayload.length, 0)
})


// سیاست فهرست‌ها/جزئیات عمومی: ذخیره مجاز، ولی هر بار اعتبارسنجی. `max-age`
// غیرصفر اینجا یعنی بعد از ویرایش پنل تا آن مدت نسخه‌ی قدیمی دیده می‌شود؛ پس
// هم خود هدر و هم مسیر ۳۰۴ (که هزینه‌ی تازگی را کم می‌کند) بررسی می‌شود.
test('فهرست‌های عمومی بلافاصله بازاعتبارسنجی می‌شوند و ۳۰۴ می‌گیرند', async () => {
  for (const url of [
    '/api/news?limit=5',
    '/api/jobs?limit=5',
    '/api/classifieds?limit=5',
    '/api/businesses?limit=5',
  ]) {
    const first = await app.inject({ method: 'GET', url })
    assert.equal(first.statusCode, 200, url)
    assert.equal(first.headers['cache-control'], 'public, max-age=0, must-revalidate', url)
    assert.ok(first.headers.etag, `${url} باید ETag داشته باشد`)

    const revalidated = await app.inject({
      method: 'GET',
      url,
      headers: { 'if-none-match': String(first.headers.etag) },
    })
    assert.equal(revalidated.statusCode, 304, `${url} با ETag یکسان باید ۳۰۴ بدهد`)
    assert.equal(revalidated.rawPayload.length, 0, url)
  }
})

test('مقایسه‌ی If-None-Match مستقل آزمایش می‌شود', () => {
  const etag = 'W/"abc"'
  assert.equal(matchesIfNoneMatch(undefined, etag), false)
  assert.equal(matchesIfNoneMatch('W/"abc"', etag), true)
  assert.equal(matchesIfNoneMatch('"abc"', etag), true)
  assert.equal(matchesIfNoneMatch('W/"x", W/"abc"', etag), true)
  assert.equal(matchesIfNoneMatch('*', etag), true)
  assert.equal(matchesIfNoneMatch('W/"abcd"', etag), false)
  assert.equal(matchesIfNoneMatch('', etag), false)
})

test('مسیرهای حساس status و my هرگز ETag نمی‌گیرند (حتی با percent-encoding)', async () => {
  for (const url of [
    '/api/jobs/status/__probe/tok',
    '/api/classifieds/status/__probe/tok',
    '/api/my/__cache-probe',
    '/api/%6dy/__cache-probe',
  ]) {
    const res = await app.inject({ method: 'GET', url })
    assert.equal(res.statusCode, 200, url)
    assert.equal(res.headers.etag, undefined, `${url} نباید ETag داشته باشد`)
  }
})
