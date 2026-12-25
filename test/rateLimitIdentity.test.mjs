import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'

// این فایل با شمارنده‌ی مشترک دیتابیس اجرا می‌شود تا همان مسیری که برای چند
// نمونه API لازم است واقعاً سنجیده شود (نه فقط store حافظه‌ای پیش‌فرض).
process.env.RATE_LIMIT_STORE = 'postgres'

const { ipv6Hextets, normalizeAddressForRateLimit, rateLimitKey } = await import('../src/lib/rateLimitKey.js')
const { PostgresRateLimitStore, incrementRateLimitCounter, routeNamespace } = await import(
  '../src/lib/rateLimitStore.js'
)
const { config } = await import('../src/config.js')
const { buildApp } = await import('../src/app.js')
const { closePool, query } = await import('../src/db/pool.js')

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
// شمارنده‌ی مشترک بین اجراها باقی می‌ماند؛ IP یکتا برای هر اجرا تضمین می‌کند
// سهمیه‌ی ثبت‌نام اجرای قبلی روی این اجرا اثر نگذارد.
const signupIp = `198.51.100.${1 + (Number.parseInt(runId, 16) % 250)}`
const aliceEmail = `ident-a-${runId}@example.test`
const bobEmail = `ident-b-${runId}@example.test`
const password = 'RateLimitPass123!'

let app
let aliceCookie
let aliceCsrf
let bobCookie
let bobCsrf

async function csrfFor(cookie) {
  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { origin: ORIGIN },
    cookies: { tillsamans_sid: cookie },
  })
  return me.cookies.find((item) => item.name === 'tillsamans_csrf')?.value
}

async function signup(email, ip) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: ip,
    payload: { displayName: 'آزمون کلید نرخ', email, password },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.cookies.find((item) => item.name === 'tillsamans_sid')?.value
}

function upload(cookie, csrf, ip) {
  return app.inject({
    method: 'POST',
    url: '/api/admin/ad-images',
    headers: { origin: ORIGIN, 'x-csrf-token': csrf },
    remoteAddress: ip,
    cookies: { tillsamans_sid: cookie, tillsamans_csrf: csrf },
  })
}

test('IPv6 روی /64 گروه می‌شود و IPv4-mapped به IPv4 تبدیل می‌شود', () => {
  assert.equal(normalizeAddressForRateLimit('203.0.113.7'), '203.0.113.7')
  assert.equal(normalizeAddressForRateLimit('::ffff:203.0.113.7'), '203.0.113.7')
  // شکل کامل IPv4-mapped که با «::» شروع نمی‌شود هم به IPv4 تبدیل می‌شود.
  assert.equal(normalizeAddressForRateLimit('0:0:0:0:0:ffff:203.0.113.8'), '203.0.113.8')
  assert.equal(normalizeAddressForRateLimit(''), 'unknown')

  assert.deepEqual(ipv6Hextets('::1'), [0, 0, 0, 0, 0, 0, 0, 1])
  assert.deepEqual(ipv6Hextets('2001:db8::1'), [0x2001, 0x0db8, 0, 0, 0, 0, 0, 1])
  assert.equal(ipv6Hextets('2001:db8:::1'), null)
  assert.equal(ipv6Hextets('1:2:3:4:5:6:7:8:9'), null)

  // دو آدرس داخل یک /64 یک کلید می‌دهند؛ /64 دیگر کلید دیگری است.
  const a = normalizeAddressForRateLimit('2001:db8:1:2:aaaa::1')
  const b = normalizeAddressForRateLimit('2001:db8:1:2:bbbb::9')
  const c = normalizeAddressForRateLimit('2001:db8:1:3::1')
  assert.equal(a, b)
  assert.notEqual(a, c)

  // پیشوند غیرمضرب‌بزرگ‌تر از ۱۶، بیت‌های یک hextet را ماسک می‌کند.
  assert.equal(
    normalizeAddressForRateLimit('2001:db8:1:2:aaaa::1', { prefixBits: 68 }),
    '2001:db8:1:2:a000:0:0:0',
  )

  // /128 همه‌ی بیت‌ها را نگه می‌دارد.
  assert.notEqual(
    normalizeAddressForRateLimit('2001:db8::1', { prefixBits: 128 }),
    normalizeAddressForRateLimit('2001:db8::2', { prefixBits: 128 }),
  )
})

test('کلید نرخ هویت کاربر را بر IP ترجیح می‌دهد و هرگز خام نیست', () => {
  const sameIp = '198.51.100.50'
  const anonymous1 = rateLimitKey({ ip: sameIp })
  const anonymous2 = rateLimitKey({ ip: sameIp })
  assert.equal(anonymous1, anonymous2)
  assert.match(anonymous1, /^[0-9a-f]{40}$/)
  assert.equal(anonymous1.includes(sameIp), false)
  assert.equal(anonymous1.includes('198'), false)

  const alice = rateLimitKey({ ip: sameIp, authUser: { id: '7' } })
  const bob = rateLimitKey({ ip: sameIp, authUser: { id: '8' } })
  assert.notEqual(alice, anonymous1, 'کاربر وارد‌شده سهمیه‌ی IP را مصرف نمی‌کند')
  assert.notEqual(alice, bob)
  // عوض شدن IP کاربر لاگین‌شده کلید را عوض نمی‌کند.
  assert.equal(alice, rateLimitKey({ ip: '203.0.113.99', authUser: { id: '7' } }))
})

test('namespace همان مسیر است تا سهمیه‌های مسیرها قاطی نشوند', () => {
  assert.equal(routeNamespace({ method: 'POST', url: '/api/auth/login' }), 'POST /api/auth/login')
  assert.equal(routeNamespace(undefined), 'global')
})

test('شمارنده‌ی مشترک اتمیک است، پنجره را ریست می‌کند و namespace را جدا نگه می‌دارد', async () => {
  const namespace = `test-atomic-${runId}`
  const first = await incrementRateLimitCounter({ namespace, key: 'k1', windowMs: 60_000 })
  const second = await incrementRateLimitCounter({ namespace, key: 'k1', windowMs: 60_000 })
  assert.equal(first.current, 1)
  assert.equal(second.current, 2)
  assert.ok(second.ttl > 0 && second.ttl <= 60_000)

  const otherNamespace = await incrementRateLimitCounter({ namespace: `${namespace}-other`, key: 'k1', windowMs: 60_000 })
  assert.equal(otherNamespace.current, 1, 'کلید یکسان در مسیر دیگر شمارش جدا دارد')

  const shortWindow = await incrementRateLimitCounter({ namespace, key: 'k2', windowMs: 80 })
  assert.equal(shortWindow.current, 1)
  await new Promise((resolve) => setTimeout(resolve, 140))
  const afterExpiry = await incrementRateLimitCounter({ namespace, key: 'k2', windowMs: 80 })
  assert.equal(afterExpiry.current, 1, 'پنجره‌ی تمام‌شده از یک شروع می‌شود')

  await query('DELETE FROM rate_limit_counters WHERE namespace = ANY($1::text[])', [
    [namespace, `${namespace}-other`],
  ])
})

test('پاک‌سازی دوره‌ای فقط پنجره‌های قدیمی را حذف می‌کند', async () => {
  const namespace = `test-purge-${runId}`
  await query(
    `INSERT INTO rate_limit_counters (namespace, bucket_key, hits, reset_at)
     VALUES ($1, 'old', 3, now() - interval '2 days'), ($1, 'fresh', 1, now() + interval '1 minute')`,
    [namespace],
  )

  const { rows } = await query('SELECT purge_rate_limit_counters() AS removed')
  assert.ok(Number(rows[0].removed) >= 1)

  const { rows: left } = await query('SELECT bucket_key FROM rate_limit_counters WHERE namespace = $1 ORDER BY bucket_key', [
    namespace,
  ])
  assert.deepEqual(
    left.map((row) => row.bucket_key),
    ['fresh'],
  )
  await query('DELETE FROM rate_limit_counters WHERE namespace = $1', [namespace])
})

test('store دیتابیس قرارداد child/incr کتابخانه را رعایت می‌کند', async () => {
  const parent = new PostgresRateLimitStore({ routeInfo: { method: 'POST', url: '/api/x' } })
  const child = parent.child({ routeInfo: { method: 'GET', url: '/api/y' } })
  assert.equal(parent.namespace, 'POST /api/x')
  assert.equal(child.namespace, 'GET /api/y')
  assert.equal(new PostgresRateLimitStore({}).namespace, 'global')

  const result = await new Promise((resolve, reject) => {
    child.incr('key', (error, value) => (error ? reject(error) : resolve(value)), 60_000, 10)
  })
  assert.equal(result.current, 1)
  await query("DELETE FROM rate_limit_counters WHERE namespace = 'GET /api/y'")
})

const increment = (store, key, max) =>
  new Promise((resolve, reject) => {
    store.incr(key, (error, value) => (error ? reject(error) : resolve(value)), 60_000, max)
  })

const counterHits = async (namespace, key) => {
  const { rows } = await query(
    'SELECT hits FROM rate_limit_counters WHERE namespace = $1 AND bucket_key = $2',
    [namespace, key],
  )
  return rows.length === 0 ? 0 : Number(rows[0].hits)
}

// قصد اصلی این store: هر درخواست یک upsert در DB نزند. سیاست «رزرو بلوک»
// باید تعداد نوشتن‌ها را به یک‌بیستم برساند و شمارش را برای کلاینت دقیق نگه دارد.
test('store دیتابیس upsert را در بلوک‌ها جمع می‌کند و شمارش را دقیق برمی‌گرداند', async () => {
  const namespace = `test-chunk-${runId}`
  let writes = 0
  const store = new PostgresRateLimitStore({
    routeNamespace: namespace,
    chunkSize: 20,
    runQuery: (sql, params) => {
      writes += 1
      return query(sql, params)
    },
  })

  const currents = []
  for (let index = 0; index < 25; index += 1) {
    currents.push((await increment(store, 'cg', 300)).current)
  }

  assert.deepEqual(currents.slice(0, 3), [1, 2, 3], 'شمارش گزارش‌شده پیوسته است')
  assert.equal(currents.at(-1), 25)
  assert.equal(writes, 2, '۲۵ درخواست = ۲ نوشتن در DB (قبلاً ۲۵ بود)')
  assert.equal(await counterHits(namespace, 'cg'), 40, 'دیتابیس فقط بلوک‌ها را جمع می‌زند')

  await query('DELETE FROM rate_limit_counters WHERE namespace = $1', [namespace])
})

test('بلوک هرگز از سقف مسیر بزرگ‌تر نیست و پس از پر شدن پنجره دوباره نوشته نمی‌شود', async () => {
  const namespace = `test-chunk-cap-${runId}`
  const store = new PostgresRateLimitStore({ routeNamespace: namespace, chunkSize: 20 })

  // سقف ۴: رزرو باید ۴ باشد، نه ۲۰؛ وگرنه درخواست اول ۴۲۹ می‌گیرد.
  assert.equal((await increment(store, 'small', 4)).current, 1)
  assert.equal(await counterHits(namespace, 'small'), 4, 'رزرو = min(chunkSize, max)')

  // تا سقف مجاز و یک درخواست بیشتر؛ عبور از سقف فقط یک بلوک اضافه می‌نویسد
  // و بعد از آن تا پایان پنجره هیچ نوشتنی در DB ندارد.
  for (let index = 0; index < 14; index += 1) await increment(store, 'small', 4)
  const afterOverflow = await counterHits(namespace, 'small')
  assert.equal(afterOverflow, 8, 'پس از عبور از سقف فقط یک رزرو اضافه شد')

  for (let index = 0; index < 10; index += 1) await increment(store, 'small', 4)
  assert.equal(await counterHits(namespace, 'small'), afterOverflow, 'کلاینت مسدود هیچ نوشتنی در DB ندارد')

  await query('DELETE FROM rate_limit_counters WHERE namespace = $1', [namespace])
})

test('شمارنده‌ی مشترک مقدار سفارشی بلوک را هم اتمیک اضافه می‌کند', async () => {
  const namespace = `test-amount-${runId}`
  const first = await incrementRateLimitCounter({ namespace, key: 'k', windowMs: 60_000, amount: 5 })
  const second = await incrementRateLimitCounter({ namespace, key: 'k', windowMs: 60_000, amount: 3 })
  assert.equal(first.current, 5)
  assert.equal(second.current, 8)
  await query('DELETE FROM rate_limit_counters WHERE namespace = $1', [namespace])
})

before(async () => {
  assert.equal(config.rateLimitStore.driver, 'postgres', 'این تست باید با شمارنده‌ی مشترک اجرا شود')
  app = await buildApp({ logger: false })
  // سهمیه‌ی ثبت‌نام یکتای هر اجرا؛ شمارنده‌های اجراهای قبلی روی این آزمون اثر نگذارند.
  await query("DELETE FROM rate_limit_counters WHERE namespace = 'POST /api/auth/signup'")
  aliceCookie = await signup(aliceEmail, signupIp)
  bobCookie = await signup(bobEmail, signupIp)
  await query("UPDATE users SET role = 'admin' WHERE email = ANY($1::text[])", [[aliceEmail, bobEmail]])
  aliceCsrf = await csrfFor(aliceCookie)
  bobCsrf = await csrfFor(bobCookie)
})

after(async () => {
  await query('DELETE FROM users WHERE email = ANY($1::text[])', [[aliceEmail, bobEmail]])
  await app.close()
  await closePool()
  delete process.env.RATE_LIMIT_STORE
})

test('با شمارنده‌ی مشترک، دو مدیر پشت یک IP سهمیه‌ی آپلود جدا دارند', async () => {
  const ip = '198.51.100.61'
  const limit = config.rateLimits.panelUpload.max

  for (let attempt = 1; attempt <= limit; attempt += 1) {
    const response = await upload(aliceCookie, aliceCsrf, ip)
    assert.equal(response.statusCode, 415, `درخواست ${attempt}: ${response.body}`)
  }
  const blocked = await upload(aliceCookie, aliceCsrf, ip)
  assert.equal(blocked.statusCode, 429)
  assert.equal(blocked.json().code, 'rate_limited')

  // همان IP، کاربر دیگر: سهمیه‌ی خودش را دارد (کلید = شناسه کاربر).
  const bob = await upload(bobCookie, bobCsrf, ip)
  assert.equal(bob.statusCode, 415, bob.body)

  const { rows } = await query(
    `SELECT count(*)::int AS buckets FROM rate_limit_counters
      WHERE namespace = 'POST /api/admin/ad-images' AND reset_at > now()`,
  )
  assert.ok(rows[0].buckets >= 2, 'هر کاربر یک bucket جدا در شمارنده‌ی مشترک دارد')
})
