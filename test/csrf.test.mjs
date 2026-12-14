import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'

const { buildApp } = await import('../src/app.js')
const { closePool } = await import('../src/db/pool.js')
const { CSRF_COOKIE, CSRF_HEADER, tokensMatch } = await import('../src/lib/csrf.js')

const ORIGIN = 'http://localhost:5173'
let app

function call(method, url, { headers = {}, cookies } = {}) {
  return app.inject({
    method,
    url,
    headers: { origin: ORIGIN, ...headers },
    remoteAddress: '198.51.100.61',
    ...(method === 'GET' || method === 'HEAD' ? {} : { payload: {} }),
    ...(cookies ? { cookies } : {}),
  })
}

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await app.close()
  await closePool()
})

test('توکن‌های ناهمخوان رد می‌شوند و مقایسه ثابت‌زمان است', () => {
  assert.equal(tokensMatch('a'.repeat(48), 'a'.repeat(48)), true)
  assert.equal(tokensMatch('a'.repeat(48), 'a'.repeat(47) + 'b'), false)
  assert.equal(tokensMatch('', ''), false)
  assert.equal(tokensMatch(undefined, 'x'), false)
})

test('درخواست تغییردهنده از سایت دیگر با Sec-Fetch-Site رد می‌شود', async () => {
  const blocked = await call('POST', '/api/auth/login', {
    headers: { 'sec-fetch-site': 'cross-site' },
  })
  assert.equal(blocked.statusCode, 403, blocked.body)
  assert.equal(blocked.json().code, 'cross_site_blocked')

  // GET از سایت دیگر خطری ندارد (بدون اثر جانبی).
  const safe = await call('GET', '/api/health', { headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(safe.statusCode, 200)
})

test('درخواست مرورگری بدون توکن double-submit رد می‌شود', async () => {
  const noToken = await call('PATCH', '/api/admin/team/1', {
    headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    cookies: { tillsamans_csrf: 'a'.repeat(48) },
  })
  assert.equal(noToken.statusCode, 403, noToken.body)
  assert.equal(noToken.json().code, 'csrf_token_invalid')

  const mismatch = await call('PATCH', '/api/admin/team/1', {
    headers: {
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      [CSRF_HEADER]: 'b'.repeat(48),
    },
    cookies: { tillsamans_csrf: 'a'.repeat(48) },
  })
  assert.equal(mismatch.statusCode, 403)
  assert.equal(mismatch.json().code, 'csrf_token_invalid')

  const matched = await call('PATCH', '/api/admin/team/1', {
    headers: {
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      [CSRF_HEADER]: 'a'.repeat(48),
    },
    cookies: { tillsamans_csrf: 'a'.repeat(48) },
  })
  // توکن درست است، پس به لایه‌ی بعد (احراز هویت) می‌رسد.
  assert.equal(matched.statusCode, 401, matched.body)
})

test('کوکی CSRF خواندنی صادر می‌شود تا پنل بتواند هدر را بسازد', async () => {
  const response = await call('GET', '/api/auth/me')
  assert.equal(response.statusCode, 200)

  const raw = response.headers['set-cookie']
  const header = Array.isArray(raw) ? raw.find((item) => item.startsWith(CSRF_COOKIE)) : raw
  assert.ok(header, 'کوکی CSRF صادر شد')
  assert.match(header, new RegExp(`^${CSRF_COOKIE}=[0-9a-f]{48};`))
  assert.doesNotMatch(header, /HttpOnly/i, 'پنل باید بتواند مقدار را بخواند')
  assert.match(header, /SameSite=Lax/i)
})
