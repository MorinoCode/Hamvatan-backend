import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { buildApp } from '../src/app.js'
import { query } from '../src/db/pool.js'
import { issueSession } from '../src/lib/session.js'

let app
const createdUserIds = []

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
  if (createdUserIds.length) {
    await query('DELETE FROM users WHERE id = ANY($1::bigint[])', [createdUserIds])
  }
  await app.close()
})

test('PATCH /api/auth/profile، POST /change-password، POST /logout-all و GET /export کامل کار می‌کنند', async () => {
  const email = `acct-settings-${Date.now()}@example.test`
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    payload: { email, password: 'InitialStrong#Password91', displayName: 'نام اولیه' },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  const userId = signup.json().user.id
  createdUserIds.push(userId)
  const headers = authHeaders(signup)
  const cookie = headers.cookie

  // ساخت نشست دوم برای تست ابطال نشست‌های دیگر
  const second = await issueSession({ userId, ip: '127.0.0.1', userAgent: 'second-device' })
  const secondCookie = `tillsamans_sid=${second.token}`

  // ۱) ویرایش نام نمایشی (بررسی CSRF + اعتبارسنجی + موفقیت)
  const noCsrf = await app.inject({
    method: 'PATCH',
    url: '/api/auth/profile',
    headers: { cookie },
    payload: { displayName: 'نام تازه' },
  })
  assert.equal(noCsrf.statusCode, 403)

  const badName = await app.inject({
    method: 'PATCH',
    url: '/api/auth/profile',
    headers,
    payload: { displayName: 'a' },
  })
  assert.equal(badName.statusCode, 422)

  const okName = await app.inject({
    method: 'PATCH',
    url: '/api/auth/profile',
    headers,
    payload: { displayName: 'نام تازه کاربر' },
  })
  assert.equal(okName.statusCode, 200, okName.body)
  assert.equal(okName.json().user.displayName, 'نام تازه کاربر')

  // ۲) تغییر رمز عبور: رد رمز فعلی نادرست و رمز تکراری
  const wrongPw = await app.inject({
    method: 'POST',
    url: '/api/auth/change-password',
    headers,
    payload: { currentPassword: 'Wrong#Password99', newPassword: 'BrandNewStrong#Password92' },
  })
  assert.equal(wrongPw.statusCode, 401)

  const samePw = await app.inject({
    method: 'POST',
    url: '/api/auth/change-password',
    headers,
    payload: { currentPassword: 'InitialStrong#Password91', newPassword: 'InitialStrong#Password91' },
  })
  assert.equal(samePw.statusCode, 422)

  const okPw = await app.inject({
    method: 'POST',
    url: '/api/auth/change-password',
    headers,
    payload: { currentPassword: 'InitialStrong#Password91', newPassword: 'BrandNewStrong#Password92' },
  })
  assert.equal(okPw.statusCode, 200, okPw.body)
  assert.equal(okPw.json().revokedOtherSessions, 1)

  // نشست دوم باید باطل شده باشد ولی نشست جاری همچنان معتبر است
  const secondMe = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: secondCookie } })
  assert.equal(secondMe.json().user, null)
  const firstMe = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })
  assert.equal(firstMe.json().user?.displayName, 'نام تازه کاربر')

  // ۳) خروج از سایر دستگاه‌ها
  const third = await issueSession({ userId, ip: '127.0.0.1', userAgent: 'third-device' })
  const logoutOthers = await app.inject({
    method: 'POST',
    url: '/api/auth/logout-all',
    headers,
    payload: { keepCurrent: true },
  })
  assert.equal(logoutOthers.statusCode, 200)
  assert.equal(logoutOthers.json().revokedCount, 1)

  const thirdMe = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: `tillsamans_sid=${third.token}` },
  })
  assert.equal(thirdMe.json().user, null)

  // ۴) صادرات داده‌های شخصی GDPR بدون نشت فیلدهای محرمانه
  const exported = await app.inject({
    method: 'GET',
    url: '/api/auth/export',
    headers: { cookie },
  })
  assert.equal(exported.statusCode, 200, exported.body)
  assert.match(String(exported.headers['cache-control']), /no-store/)
  assert.match(String(exported.headers['content-disposition']), /hamvatan-data\.json/)
  const data = exported.json()
  assert.equal(data.account.email, email)
  assert.equal(data.account.displayName, 'نام تازه کاربر')
  assert.equal('password_hash' in data.account, false)
  assert.equal('totp_secret' in data.account, false)
  assert.ok(Array.isArray(data.activeSessions))
  assert.ok(Array.isArray(data.listings.jobs))
  assert.ok(Array.isArray(data.listings.classifieds))
})
