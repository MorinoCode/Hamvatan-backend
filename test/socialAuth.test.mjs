import assert from 'node:assert/strict'
import { createHash, createSign, generateKeyPairSync, randomUUID } from 'node:crypto'
import test, { after, afterEach, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closePool, query } from '../src/db/pool.js'
import { clearJwksCacheForTests, setJwksFetcherForTests } from '../src/lib/socialAuth.js'

const ORIGIN = 'http://localhost:5180'
const runId = randomUUID().slice(0, 8)
const GOOGLE_CLIENT_ID = `test-google-${runId}.apps.googleusercontent.com`
const APPLE_CLIENT_ID = `se.hamvatan.web.${runId}`

const { privateKey: googlePriv, publicKey: googlePub } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
})
const { privateKey: applePriv, publicKey: applePub } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
})

const googleJwk = { ...googlePub.export({ format: 'jwk' }), kid: 'google-k1', use: 'sig', alg: 'RS256' }
const appleJwk = { ...applePub.export({ format: 'jwk' }), kid: 'apple-k1', use: 'sig', alg: 'RS256' }

function signJwt(payload, { privateKey, kid, alg = 'RS256' }) {
  const header = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const signingInput = `${header}.${body}`
  const signer = createSign('RSA-SHA256')
  signer.update(signingInput)
  const sig = signer.sign(privateKey, 'base64url')
  return `${signingInput}.${sig}`
}

const originalOauth = structuredClone(config.auth.oauth)
const createdEmails = []
let app

before(async () => {
  app = await buildApp({ logger: false })
  config.auth.oauth.google = { clientId: GOOGLE_CLIENT_ID, clientIds: [GOOGLE_CLIENT_ID] }
  config.auth.oauth.apple = {
    clientId: APPLE_CLIENT_ID,
    clientIds: [APPLE_CLIENT_ID],
    redirectUri: `${ORIGIN}/login`,
  }
  setJwksFetcherForTests(async (provider) => ({
    keys: provider === 'google' ? [googleJwk] : [appleJwk],
    ttlMs: 60_000,
  }))
})

afterEach(() => {
  clearJwksCacheForTests()
})

after(async () => {
  config.auth.oauth = originalOauth
  setJwksFetcherForTests(null)
  clearJwksCacheForTests()
  if (createdEmails.length) {
    await query('DELETE FROM users WHERE email = ANY($1::text[])', [createdEmails])
  }
  await app?.close()
  await closePool()
})

test('GET /api/auth/providers returns public client configuration without secrets', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/auth/providers' })
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.equal(body.google.enabled, true)
  assert.equal(body.google.clientId, GOOGLE_CLIENT_ID)
  assert.equal(body.apple.enabled, true)
  assert.equal(body.apple.clientId, APPLE_CLIENT_ID)
})

test('email-only signup without displayName creates account and derives display name cleanly', async () => {
  const email = `emailonly-${runId}@example.test`
  createdEmails.push(email)

  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.211',
    payload: { email, password: 'EmailOnlyPass123!' },
  })
  assert.equal(res.statusCode, 201, res.body)
  const user = res.json().user
  assert.equal(user.email, email)
  assert.equal(user.displayName, `emailonly-${runId}`)
  assert.equal(user.hasPassword, true)
})

test('Google OAuth creates a new passwordless account, logs in returning sub, and supports passwordless deletion', async () => {
  const email = `google-user-${runId}@example.test`
  createdEmails.push(email)
  const sub = `google-sub-${runId}`
  const now = Math.floor(Date.now() / 1000)

  const idToken = signJwt(
    {
      iss: 'https://accounts.google.com',
      aud: GOOGLE_CLIENT_ID,
      sub,
      email,
      email_verified: true,
      name: 'سارا احمدی',
      exp: now + 300,
    },
    { privateKey: googlePriv, kid: 'google-k1' },
  )

  const first = await app.inject({
    method: 'POST',
    url: '/api/auth/oauth/google',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.212',
    payload: { idToken },
  })
  assert.equal(first.statusCode, 201, first.body)
  const user = first.json().user
  assert.equal(user.email, email)
  assert.equal(user.displayName, 'سارا احمدی')
  assert.equal(user.emailVerified, true)
  assert.equal(user.hasPassword, false)

  // Returning Google login finds the same account by immutable (provider, sub)
  const second = await app.inject({
    method: 'POST',
    url: '/api/auth/oauth/google',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.212',
    payload: { idToken },
  })
  assert.equal(second.statusCode, 200, second.body)
  assert.equal(second.json().user.id, user.id)

  // Social-only user can delete their account via confirm=true without a password (Apple 5.1.1(v))
  const sid = second.cookies.find((c) => c.name === config.session.cookieName)?.value
  const csrf = second.cookies.find((c) => c.name === 'tillsamans_csrf')?.value
  const del = await app.inject({
    method: 'DELETE',
    url: '/api/auth/account',
    headers: {
      origin: ORIGIN,
      cookie: `${config.session.cookieName}=${sid}; tillsamans_csrf=${csrf}`,
      'x-csrf-token': csrf,
    },
    payload: { confirm: true },
  })
  assert.equal(del.statusCode, 200, del.body)
})

test('Apple OAuth verifies SHA-256 nonce, persists first-time name & Private Relay email, and rejects wrong nonce or bad audience', async () => {
  const relayEmail = `abc-${runId}@privaterelay.appleid.com`
  createdEmails.push(relayEmail)
  const sub = `apple-sub-${runId}`
  const rawNonce = 'apple-nonce-secret-123456'
  const hashedNonce = createHash('sha256').update(rawNonce).digest('hex')
  const now = Math.floor(Date.now() / 1000)

  const idToken = signJwt(
    {
      iss: 'https://appleid.apple.com',
      aud: APPLE_CLIENT_ID,
      sub,
      email: relayEmail,
      email_verified: 'true',
      is_private_email: 'true',
      nonce: hashedNonce,
      nonce_supported: true,
      exp: now + 300,
    },
    { privateKey: applePriv, kid: 'apple-k1' },
  )

  // Wrong nonce is rejected with 401
  const badNonce = await app.inject({
    method: 'POST',
    url: '/api/auth/oauth/apple',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.213',
    payload: { idToken, nonce: 'wrong-nonce' },
  })
  assert.equal(badNonce.statusCode, 401)
  assert.equal(badNonce.json().code, 'invalid_oauth_token')

  // Valid nonce + first-time user name creates account
  const ok = await app.inject({
    method: 'POST',
    url: '/api/auth/oauth/apple',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.213',
    payload: { idToken, nonce: rawNonce, user: { firstName: 'مرتضی', lastName: 'کریمی' } },
  })
  assert.equal(ok.statusCode, 201, ok.body)
  assert.equal(ok.json().user.email, relayEmail)
  assert.equal(ok.json().user.displayName, 'مرتضی کریمی')
  assert.equal(ok.json().user.hasPassword, false)

  // Subsequent Apple login (Apple omits email/name on later logins) still resolves by sub!
  const returningToken = signJwt(
    {
      iss: 'https://appleid.apple.com',
      aud: APPLE_CLIENT_ID,
      sub,
      nonce: hashedNonce,
      nonce_supported: true,
      exp: now + 300,
    },
    { privateKey: applePriv, kid: 'apple-k1' },
  )
  const returning = await app.inject({
    method: 'POST',
    url: '/api/auth/oauth/apple',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.213',
    payload: { idToken: returningToken, nonce: rawNonce },
  })
  assert.equal(returning.statusCode, 200, returning.body)
  assert.equal(returning.json().user.id, ok.json().user.id)

  // Wrong audience is rejected
  const wrongAud = signJwt(
    {
      iss: 'https://appleid.apple.com',
      aud: 'other.app.id',
      sub,
      nonce: hashedNonce,
      exp: now + 300,
    },
    { privateKey: applePriv, kid: 'apple-k1' },
  )
  const rejected = await app.inject({
    method: 'POST',
    url: '/api/auth/oauth/apple',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.214',
    payload: { idToken: wrongAud, nonce: rawNonce },
  })
  assert.equal(rejected.statusCode, 401)
})

test('Google OAuth links to existing verified member but blocks auto-linking onto staff/admin accounts', async () => {
  const adminEmail = `staff-oauth-${runId}@example.test`
  createdEmails.push(adminEmail)

  const staffSignup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.215',
    payload: { email: adminEmail, password: 'StaffStrongPass123!' },
  })
  assert.equal(staffSignup.statusCode, 201)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [adminEmail])

  const now = Math.floor(Date.now() / 1000)
  const idToken = signJwt(
    {
      iss: 'https://accounts.google.com',
      aud: GOOGLE_CLIENT_ID,
      sub: `staff-google-${runId}`,
      email: adminEmail,
      email_verified: true,
      exp: now + 300,
    },
    { privateKey: googlePriv, kid: 'google-k1' },
  )

  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/oauth/google',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.215',
    payload: { idToken },
  })
  assert.equal(res.statusCode, 403)
  assert.equal(res.json().code, 'oauth_staff_blocked')
})

test('verified OAuth auto-linking wipes unverified pre-registered password and lets passwordless user disable 2FA', async () => {
  const victimEmail = `pretakeover-${runId}@example.test`
  createdEmails.push(victimEmail)

  // مهاجم پیش از مالک واقعی حسابی با ایمیل تأییدنشده و رمز خودش می‌سازد
  const squatterSignup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.216',
    payload: { email: victimEmail, password: 'SquatterPassword123!' },
  })
  assert.equal(squatterSignup.statusCode, 201)

  const now = Math.floor(Date.now() / 1000)
  const idToken = signJwt(
    {
      iss: 'https://accounts.google.com',
      aud: GOOGLE_CLIENT_ID,
      sub: `victim-google-${runId}`,
      email: victimEmail,
      email_verified: true,
      name: 'مالک واقعی',
      exp: now + 300,
    },
    { privateKey: googlePriv, kid: 'google-k1' },
  )

  const oauthLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/oauth/google',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.217',
    payload: { idToken },
  })
  assert.equal(oauthLogin.statusCode, 200)
  assert.equal(oauthLogin.json().user.hasPassword, false)

  // رمز ازپیش‌ثبت‌شدهٔ مهاجم دیگر کار نمی‌کند
  const squatterRetry = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.218',
    payload: { email: victimEmail, password: 'SquatterPassword123!' },
  })
  assert.equal(squatterRetry.statusCode, 401)

  // کاربر OAuth بدون رمز می‌تواند ۲FA را فعال و سپس با کد بازیابی غیرفعال کند
  const cookieHeader = oauthLogin.cookies.map((c) => `${c.name}=${c.value}`).join('; ')
  const csrfCookie = oauthLogin.cookies.find((c) => c.name === 'tillsamans_csrf')?.value ?? ''
  const setup = await app.inject({
    method: 'POST',
    url: '/api/auth/2fa/setup',
    headers: { origin: ORIGIN, cookie: cookieHeader, 'x-csrf-token': csrfCookie },
    remoteAddress: '203.0.113.217',
  })
  assert.equal(setup.statusCode, 200)
  const { secret, recoveryCodes } = setup.json()

  const { totpFor } = await import('../src/lib/twoFactor.js')
  const enable = await app.inject({
    method: 'POST',
    url: '/api/auth/2fa/enable',
    headers: { origin: ORIGIN, cookie: cookieHeader, 'x-csrf-token': csrfCookie },
    remoteAddress: '203.0.113.217',
    payload: { code: totpFor(secret, victimEmail).generate() },
  })
  assert.equal(enable.statusCode, 200)

  const cookieAfterEnable = enable.cookies.map((c) => `${c.name}=${c.value}`).join('; ')
  const csrfAfterEnable = enable.cookies.find((c) => c.name === 'tillsamans_csrf')?.value ?? ''
  const disable = await app.inject({
    method: 'POST',
    url: '/api/auth/2fa/disable',
    headers: { origin: ORIGIN, cookie: cookieAfterEnable, 'x-csrf-token': csrfAfterEnable },
    remoteAddress: '203.0.113.217',
    payload: { code: recoveryCodes[0] },
  })
  assert.equal(disable.statusCode, 200)
  assert.equal(disable.json().ok, true)
})
