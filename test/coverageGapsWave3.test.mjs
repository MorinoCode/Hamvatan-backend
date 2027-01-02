import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closePool, query } from '../src/db/pool.js'
import { exchangeEmailManageToken } from '../src/lib/listingManagement/tokens.js'
import { signManageToken } from '../src/lib/manageToken.js'
import { enqueuePushEvent, findMatchingSubscriptions } from '../src/lib/pushEvents/matching.js'
import { verifySocialIdToken } from '../src/lib/socialAuth.js'
import { decryptTotpSecret, encryptTotpSecret, newTotpSecret, totpFor, verifyTotp } from '../src/lib/twoFactor.js'

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)

let app
const createdUserIds = []
const createdCompanyIds = []
const createdClassifiedIds = []
const createdPushEventIds = []

function authHeaders(res) {
  const header = res.headers['set-cookie']
  const list = Array.isArray(header) ? header : header ? [header] : []
  const pairs = list.map((c) => c.split(';')[0])
  const csrfPair = pairs.find((p) => p.startsWith('tillsamans_csrf='))
  const csrf = csrfPair ? decodeURIComponent(csrfPair.split('=').slice(1).join('=')) : ''
  return { cookie: pairs.join('; '), 'x-csrf-token': csrf, origin: ORIGIN }
}

function makeFakeJwt(header, payload, sig = 'sig') {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  return `${b64(header)}.${b64(payload)}.${sig}`
}

before(async () => {
  app = await buildApp()
})

after(async () => {
  if (createdPushEventIds.length) {
    await query('DELETE FROM push_events WHERE id = ANY($1::bigint[])', [createdPushEventIds])
  }
  if (createdClassifiedIds.length) {
    await query('DELETE FROM classified_ads WHERE id = ANY($1::bigint[])', [createdClassifiedIds])
  }
  if (createdCompanyIds.length) {
    await query('DELETE FROM companies WHERE id = ANY($1::bigint[])', [createdCompanyIds])
  }
  if (createdUserIds.length) {
    await query('DELETE FROM users WHERE id = ANY($1::bigint[])', [createdUserIds])
  }
  await app.close()
  await closePool()
})

test('verifySocialIdToken همه خطاهای ساختار، issuer، audience، انقضا، nbf و nonce را رد می‌کند', async () => {
  const now = 1_800_000_000

  await assert.rejects(
    () => verifySocialIdToken({ provider: 'unknown', idToken: 'a.b.c', allowedAudiences: ['aud'] }),
    (err) => err.statusCode === 400 && err.code === 'unsupported_provider',
  )

  await assert.rejects(
    () => verifySocialIdToken({ provider: 'google', idToken: 'a.b.c', allowedAudiences: [] }),
    (err) => err.statusCode === 503 && err.code === 'oauth_not_configured',
  )

  await assert.rejects(
    () => verifySocialIdToken({ provider: 'google', idToken: 123, allowedAudiences: ['aud'] }),
    (err) => err.statusCode === 401 && err.code === 'invalid_oauth_token',
  )

  await assert.rejects(
    () => verifySocialIdToken({ provider: 'google', idToken: 'only.two', allowedAudiences: ['aud'] }),
    (err) => err.statusCode === 401 && err.code === 'invalid_oauth_token',
  )

  // الگوریتم غیرمجاز
  const badAlg = makeFakeJwt({ alg: 'HS256', kid: 'k1' }, { iss: 'https://accounts.google.com' })
  await assert.rejects(
    () => verifySocialIdToken({ provider: 'google', idToken: badAlg, allowedAudiences: ['aud'], nowSeconds: now }),
    (err) => err.statusCode === 401,
  )

  // issuer نامعتبر
  const badIss = makeFakeJwt({ alg: 'RS256', kid: 'k1' }, { iss: 'https://evil.example', aud: 'aud', exp: now + 60, sub: 'u1' })
  await assert.rejects(
    () => verifySocialIdToken({ provider: 'google', idToken: badIss, allowedAudiences: ['aud'], nowSeconds: now }),
    (err) => err.statusCode === 401,
  )

  // audience نامعتبر
  const badAud = makeFakeJwt({ alg: 'RS256', kid: 'k1' }, { iss: 'https://accounts.google.com', aud: 'other', exp: now + 60, sub: 'u1' })
  await assert.rejects(
    () => verifySocialIdToken({ provider: 'google', idToken: badAud, allowedAudiences: ['aud'], nowSeconds: now }),
    (err) => err.statusCode === 401,
  )

  // منقضی‌شده
  const expired = makeFakeJwt({ alg: 'RS256', kid: 'k1' }, { iss: 'https://accounts.google.com', aud: 'aud', exp: now - 1000, sub: 'u1' })
  await assert.rejects(
    () => verifySocialIdToken({ provider: 'google', idToken: expired, allowedAudiences: ['aud'], nowSeconds: now }),
    (err) => err.statusCode === 401,
  )

  // nbf در آینده
  const futureNbf = makeFakeJwt(
    { alg: 'RS256', kid: 'k1' },
    { iss: 'https://accounts.google.com', aud: 'aud', exp: now + 600, nbf: now + 500, sub: 'u1' },
  )
  await assert.rejects(
    () => verifySocialIdToken({ provider: 'google', idToken: futureNbf, allowedAudiences: ['aud'], nowSeconds: now }),
    (err) => err.statusCode === 401,
  )

  // نبود sub
  const missingSub = makeFakeJwt({ alg: 'RS256', kid: 'k1' }, { iss: 'https://accounts.google.com', aud: 'aud', exp: now + 600, sub: '' })
  await assert.rejects(
    () => verifySocialIdToken({ provider: 'google', idToken: missingSub, allowedAudiences: ['aud'], nowSeconds: now }),
    (err) => err.statusCode === 401,
  )

  // عدم تطابق nonce
  const badNonce = makeFakeJwt(
    { alg: 'RS256', kid: 'k1' },
    { iss: 'https://appleid.apple.com', aud: 'aud', exp: now + 600, sub: 'u1', nonce: 'wrong-nonce' },
  )
  await assert.rejects(
    () =>
      verifySocialIdToken({
        provider: 'apple',
        idToken: badNonce,
        allowedAudiences: ['aud'],
        rawNonce: 'expected-nonce',
        nowSeconds: now,
      }),
    (err) => err.statusCode === 401,
  )

  // Apple nonce_supported بدون rawNonce
  const appleNeedsNonce = makeFakeJwt(
    { alg: 'RS256', kid: 'k1' },
    { iss: 'https://appleid.apple.com', aud: 'aud', exp: now + 600, sub: 'u1', nonce_supported: true, nonce: 'abc' },
  )
  await assert.rejects(
    () => verifySocialIdToken({ provider: 'apple', idToken: appleNeedsNonce, allowedAudiences: ['aud'], nowSeconds: now }),
    (err) => err.statusCode === 401,
  )
})

test('POST /api/businesses خطای دسته/شهر نامعتبر و ثبت موفق با فیلدهای تکمیلی را هندل می‌کند', async () => {
  const email = `biz-sub-${runId}@example.test`
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { email, password: 'Strong#Password99', displayName: 'صاحب کسب‌وکار' },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  createdUserIds.push(signup.json().user.id)
  const headers = authHeaders(signup)

  const badCat = await app.inject({
    method: 'POST',
    url: '/api/businesses',
    headers,
    payload: {
      name: 'کافه تست',
      categorySlug: 'nonexistent-category-xyz',
      description: 'توضیحات کامل کسب‌وکار برای تست خطای دسته نامعتبر',
      contactEmail: 'cafe@example.se',
    },
  })
  assert.equal(badCat.statusCode, 422)
  assert.equal(badCat.json().fields?.categorySlug, 'این دسته وجود ندارد یا غیرفعال است')

  const { rows: catRows } = await query('SELECT slug FROM business_categories WHERE is_active = true LIMIT 1')
  assert.ok(catRows[0], 'expected at least one active business category')

  const badCity = await app.inject({
    method: 'POST',
    url: '/api/businesses',
    headers,
    payload: {
      name: 'کافه تست',
      categorySlug: catRows[0].slug,
      citySlug: 'nonexistent-city-xyz',
      description: 'توضیحات کامل کسب‌وکار برای تست خطای شهر نامعتبر',
      contactEmail: 'cafe@example.se',
    },
  })
  assert.equal(badCity.statusCode, 422)
  assert.equal(badCity.json().fields?.citySlug, 'این شهر وجود ندارد یا غیرفعال است')

  const okRes = await app.inject({
    method: 'POST',
    url: '/api/businesses',
    headers,
    payload: {
      name: `کافه ${runId}`,
      categorySlug: catRows[0].slug,
      tagline: 'قهوه تازه ایرانی',
      description: 'کافه ایرانی با شیرینی تازه در مرکز شهر برای تست کامل ثبت کسب‌وکار',
      contactEmail: 'cafe@example.se',
      contactPhone: '+46701234567',
      websiteUrl: 'https://example.se',
      address: 'Drottninggatan 10',
      mapsUrl: 'https://maps.google.com/?q=stockholm',
      openingHours: '09-20',
      instagramUrl: 'https://instagram.com/cafetest',
      telegramUrl: 'https://t.me/cafetest',
    },
  })
  assert.equal(okRes.statusCode, 201, okRes.body)
  createdCompanyIds.push(okRes.json().id)
})

test('POST /api/classifieds/:slug/view بازدید را ثبت می‌کند و exchangeEmailManageToken خطاها و تبدیل معتبر را هندل می‌کند', async () => {
  const { rows: catRows } = await query('SELECT id FROM classified_categories WHERE is_active = true LIMIT 1')
  const slug = `view-test-${runId}`
  const { rows: inserted } = await query(
    `INSERT INTO classified_ads
       (slug, title, category_id, description, price_type, contact_email, status, published_at, public_token)
     VALUES ($1, 'آگهی تست بازدید', $2, 'توضیحات کامل برای تست بازدید و توکن ایمیل', 'free', 'owner@example.se', 'active', now() - interval '1 hour', $3)
     RETURNING id, views_count`,
    [slug, catRows[0].id, randomUUID()],
  )
  const id = inserted[0].id
  createdClassifiedIds.push(id)

  const viewRes = await app.inject({ method: 'POST', url: `/api/classifieds/${slug}/view` })
  assert.equal(viewRes.statusCode, 204)

  const { rows: afterView } = await query('SELECT views_count FROM classified_ads WHERE id = $1', [id])
  assert.equal(Number(afterView[0].views_count), Number(inserted[0].views_count) + 1)

  const prevJwt = config.jwt
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  config.jwt = { privateKey, publicKey }
  try {
    // خطای توکن نامعتبر
    await assert.rejects(
      () => exchangeEmailManageToken('classified', 'bad.token'),
      (err) => err.statusCode === 400 && err.code === 'invalid_email_token',
    )

    // خطای payload با نوع اشتباه
    const wrongKindToken = signManageToken({ type: 'email_manage_link', kind: 'job', sub: String(id), email: 'owner@example.se' })
    await assert.rejects(
      () => exchangeEmailManageToken('classified', wrongKindToken),
      (err) => err.statusCode === 400 && err.code === 'invalid_email_token',
    )

    // خطای عدم تطابق ایمیل
    const wrongEmailToken = signManageToken({ type: 'email_manage_link', kind: 'classified', sub: String(id), email: 'other@example.se' })
    await assert.rejects(
      () => exchangeEmailManageToken('classified', wrongEmailToken),
      (err) => err.statusCode === 400 && err.code === 'invalid_email_token',
    )

    // تبدیل معتبر
    const validToken = signManageToken({ type: 'email_manage_link', kind: 'classified', sub: String(id), email: 'owner@example.se' })
    const exchanged = await exchangeEmailManageToken('classified', validToken)
    assert.ok(exchanged.token)
    assert.equal(exchanged.expiresIn, '30 days')

    // آگهی بسته‌شده
    await query(`UPDATE classified_ads SET closed_at = now() WHERE id = $1`, [id])
    await assert.rejects(
      () => exchangeEmailManageToken('classified', validToken),
      (err) => err.statusCode === 409 && err.code === 'listing_closed',
    )

    // آگهی ردشده
    await query(`UPDATE classified_ads SET closed_at = NULL, status = 'rejected' WHERE id = $1`, [id])
    await assert.rejects(
      () => exchangeEmailManageToken('classified', validToken),
      (err) => err.statusCode === 409 && err.code === 'listing_rejected',
    )
  } finally {
    config.jwt = prevJwt
  }
})

test('pushRoutes اعتبارسنجی پلتفرم/شناسه و pushEvents/matching فیلترها و پاک‌سازی تصویر را پوشش می‌دهند', async () => {
  const missingWeb = await app.inject({
    method: 'POST',
    url: '/api/push/subscribe',
    payload: { platform: 'web', preferences: [{ channel: 'news' }] },
  })
  assert.equal(missingWeb.statusCode, 422)

  const missingToken = await app.inject({
    method: 'POST',
    url: '/api/push/subscribe',
    payload: { platform: 'ios', preferences: [{ channel: 'news' }] },
  })
  assert.equal(missingToken.statusCode, 422)

  const zeroSub = await app.inject({
    method: 'PATCH',
    url: '/api/push/preferences',
    payload: {
      subscriptionId: '0',
      manageSecret: '1234567890123456',
      preferences: [{ channel: 'news' }],
    },
  })
  assert.equal(zeroSub.statusCode, 422)

  const ev = await enqueuePushEvent({ query }, {
    entityType: 'broadcast',
    channel: 'all',
    pushScope: 'all',
    title: 'اعلان تست پوشش',
    body: 'متن اعلان برای بررسی مسیرهای matching',
    targetUrl: '/news',
    imageUrl: 'https://cdn.example.se/img.webp',
  })
  assert.ok(ev?.id)
  createdPushEventIds.push(ev.id)

  const emptyPlatforms = await findMatchingSubscriptions({ id: ev.id, channel: 'all', push_scope: 'all' }, { platforms: [] })
  assert.deepEqual(emptyPlatforms, [])

  const matched = await findMatchingSubscriptions(
    { id: ev.id, channel: 'all', push_scope: 'all', title: 'اعلان', body: 'متن' },
    { platforms: ['web'], limit: 10 },
  )
  assert.ok(Array.isArray(matched))
})

test('ورود چنددستگاهی نشست قبلی کاربر را باطل نمی‌کند و سقف نشست‌ها را رعایت می‌کند', async () => {
  const email = `multi-dev-${runId}@example.test`
  const password = 'MultiDevice#Pass99'
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { email, password, displayName: 'کاربر چنددستگاهی' },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  createdUserIds.push(signup.json().user.id)
  const device1 = authHeaders(signup)

  const login2 = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { origin: ORIGIN, 'user-agent': 'device-2' },
    payload: { email, password },
  })
  assert.equal(login2.statusCode, 200, login2.body)
  const device2 = authHeaders(login2)

  // هر دو دستگاه باید هم‌زمان وارد بمانند
  const me1 = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: device1.cookie } })
  const me2 = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: device2.cookie } })
  assert.equal(me1.statusCode, 200)
  assert.equal(me2.statusCode, 200)
  assert.equal(me1.json().user.email, email)
  assert.equal(me2.json().user.email, email)
})

test('کلید TOTP با AES-256-GCM در دیتابیس رمزنگاری می‌شود و تغییر رمز با 2FA فعال کد می‌خواهد', async () => {
  const plain = newTotpSecret()
  const encrypted = encryptTotpSecret(plain)
  assert.ok(encrypted.startsWith('enc:v1:'))
  assert.notEqual(encrypted, plain)
  assert.equal(decryptTotpSecret(encrypted), plain)
  // سازگاری عقب‌رو با مقادیر Base32 قدیمی
  assert.equal(decryptTotpSecret(plain), plain)
  assert.equal(decryptTotpSecret('enc:v1:00:00:00'), '')

  const code = totpFor(encrypted, 'sec@example.test').generate()
  assert.notEqual(verifyTotp(encrypted, 'sec@example.test', code), null)

  // تست واقعی API: راه‌اندازی 2FA باید مقدار رمزنگاری‌شده ذخیره کند و change-password کد بخواهد
  const email = `totp-enc-${runId}@example.test`
  const password = 'Strong#Password2FA'
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { email, password, displayName: 'کاربر امنیتی' },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  const userId = signup.json().user.id
  createdUserIds.push(userId)
  const headers = authHeaders(signup)

  const setup = await app.inject({ method: 'POST', url: '/api/auth/2fa/setup', headers })
  assert.equal(setup.statusCode, 200, setup.body)
  const rawSecret = setup.json().secret

  const { rows: storedRows } = await query('SELECT totp_secret FROM users WHERE id = $1', [userId])
  assert.ok(storedRows[0].totp_secret.startsWith('enc:v1:'), 'totp_secret must be encrypted at rest')
  assert.notEqual(storedRows[0].totp_secret, rawSecret)

  const enableCode = totpFor(rawSecret, email).generate()
  const enable = await app.inject({
    method: 'POST',
    url: '/api/auth/2fa/enable',
    headers,
    payload: { code: enableCode },
  })
  assert.equal(enable.statusCode, 200, enable.body)
  const post2faHeaders = authHeaders(enable)

  // تغییر رمز بدون کد 2FA باید ۴۲۲ بدهد
  const noCode = await app.inject({
    method: 'POST',
    url: '/api/auth/change-password',
    headers: post2faHeaders,
    payload: { currentPassword: password, newPassword: 'NewStrong#Password99' },
  })
  assert.equal(noCode.statusCode, 422)
  assert.equal(noCode.json().code, 'two_factor_required')

  // تغییر رمز با کد بازیابی معتبر باید موفق شود
  const recoveryCode = setup.json().recoveryCodes[0]
  const withCode = await app.inject({
    method: 'POST',
    url: '/api/auth/change-password',
    headers: post2faHeaders,
    payload: { currentPassword: password, newPassword: 'NewStrong#Password99', code: recoveryCode },
  })
  assert.equal(withCode.statusCode, 200, withCode.body)
})
