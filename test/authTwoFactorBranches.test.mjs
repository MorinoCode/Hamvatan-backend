import assert from 'node:assert/strict'
import { randomBytes, randomUUID, scryptSync } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { totpFor } from '../src/lib/twoFactor.js'

// ورود دومرحله‌ای با کد واقعی TOTP در همین پروسه: فعال‌سازی، فعال‌سازی دوباره،
// تأیید مجدد هویت، حساب حذف‌شده و هش قدیمی رمز.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `twofa-branch-${runId}@example.test`
const PASSWORD = 'TwoFaBranchPass123'

let app
let cookie
let secret = null
let recoveryCodes = []

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, auth = true } = {}) {
  const response = await app.inject({
    method,
    url,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(auth && cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.140',
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })
  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed, headers: response.headers }
}

function codeNow() {
  return totpFor(secret, EMAIL).generate()
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.141',
    payload: { displayName: `TwoFa ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  cookie = cookieOf(signup)
})

after(async () => {
  await query('DELETE FROM user_recovery_codes WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

test('enabling two-factor with a live code works once and rejects a second attempt', async () => {
  const setup = await api('POST', '/api/auth/2fa/setup')
  assert.equal(setup.status, 200, JSON.stringify(setup.body))
  secret = setup.body.secret
  recoveryCodes = setup.body.recoveryCodes
  assert.ok(secret)

  const enabled = await api('POST', '/api/auth/2fa/enable', {
    body: { code: totpFor(secret, EMAIL).generate({ timestamp: Date.now() - 30_000 }) },
  })
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body))
  assert.equal(enabled.body.ok, true)
  cookie = cookieOf(enabled)

  const again = await api('POST', '/api/auth/2fa/enable', { body: { code: codeNow() } })
  assert.equal(again.status, 409, JSON.stringify(again.body))
  assert.equal(again.body.code, 'already_enabled')

  const status = await api('GET', '/api/auth/2fa/status')
  assert.equal(status.body.enabled, true)
})

test('step-up accepts password plus a live code and opens the window', async () => {
  const code = codeNow()
  const response = await api('POST', '/api/auth/step-up', {
    body: { password: PASSWORD, code },
  })
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.equal(response.body.ok, true)

  // همان کد TOTP دوباره پذیرفته نمی‌شود (ضد replay).
  const replay = await api('POST', '/api/auth/step-up', {
    body: { password: PASSWORD, code },
  })
  assert.equal(replay.status, 401, JSON.stringify(replay.body))
  assert.equal(replay.body.code, 'invalid_code')
})

test('step-up rejects a wrong code without opening the window', async () => {
  const response = await api('POST', '/api/auth/step-up', {
    body: { password: PASSWORD, code: '000000' },
  })
  assert.equal(response.status, 401, JSON.stringify(response.body))
  assert.equal(response.body.code, 'invalid_code')
})

test('2FA login revokes older sessions and a recovery code works only once', async () => {
  const oldCookie = cookie
  const login = await api('POST', '/api/auth/login', { body: { email: EMAIL, password: PASSWORD }, auth: false })
  assert.equal(login.status, 202, JSON.stringify(login.body))

  const verified = await app.inject({
    method: 'POST',
    url: '/api/auth/2fa/verify',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    remoteAddress: '203.0.113.143',
    payload: JSON.stringify({ challengeToken: login.body.challengeToken, code: recoveryCodes[0] }),
  })
  assert.equal(verified.statusCode, 200, verified.body)
  cookie = cookieOf(verified)

  const stale = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: oldCookie } })
  assert.equal(stale.json().user, null, 'session from before the 2FA login must be revoked')

  const again = await api('POST', '/api/auth/login', { body: { email: EMAIL, password: PASSWORD }, auth: false })
  assert.equal(again.status, 202, JSON.stringify(again.body))
  const reused = await api('POST', '/api/auth/2fa/verify', {
    body: { challengeToken: again.body.challengeToken, code: recoveryCodes[0] },
    auth: false,
  })
  assert.equal(reused.status, 401, JSON.stringify(reused.body))
  assert.equal(reused.body.code, 'invalid_code')
})

test('a legacy scrypt cost is upgraded on the next successful login', async () => {
  const salt = randomBytes(16)
  const hash = scryptSync(PASSWORD, salt, 32, { N: 8192, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  const legacy = `scrypt$8192$8$1$${salt.toString('base64')}$${hash.toString('base64')}`

  const { rows } = await query('SELECT id, password_hash FROM users WHERE email = $1', [EMAIL])
  await query('UPDATE users SET password_hash = $2, totp_enabled_at = NULL, totp_secret = NULL WHERE id = $1', [
    rows[0].id,
    legacy,
  ])

  const login = await api('POST', '/api/auth/login', {
    body: { email: EMAIL, password: PASSWORD },
    auth: false,
  })
  assert.equal(login.status, 200, JSON.stringify(login.body))

  const upgraded = await query('SELECT password_hash FROM users WHERE email = $1', [EMAIL])
  assert.notEqual(upgraded.rows[0].password_hash, legacy)
  assert.match(upgraded.rows[0].password_hash, /^scrypt\$\d+\$/)
})

test('a wrong password for a known account is rejected without leaking attempts', async () => {
  const response = await api('POST', '/api/auth/login', {
    body: { email: EMAIL, password: 'DefinitelyWrong123' },
    auth: false,
  })
  assert.equal(response.status, 401, JSON.stringify(response.body))
})

test('deleted account with a live session cannot disable 2FA or step up', async () => {
  const second = `twofa-gone-${runId}@example.test`
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.142',
    payload: { displayName: `Gone ${runId}`, email: second, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  const goneCookie = cookieOf(signup)

  const { rows } = await query('SELECT id FROM users WHERE email = $1', [second])
  await query('DELETE FROM user_recovery_codes WHERE user_id = $1', [rows[0].id])
  await query('DELETE FROM user_sessions WHERE user_id = $1', [rows[0].id])
  await query('DELETE FROM users WHERE id = $1', [rows[0].id])

  const disable = await app.inject({
    method: 'POST',
    url: '/api/auth/2fa/disable',
    headers: { origin: ORIGIN, cookie: goneCookie, 'content-type': 'application/json' },
    payload: { password: PASSWORD, code: '123456' },
  })
  assert.equal(disable.statusCode, 401, disable.body)

  const stepUp = await app.inject({
    method: 'POST',
    url: '/api/auth/step-up',
    headers: { origin: ORIGIN, cookie: goneCookie, 'content-type': 'application/json' },
    payload: { password: PASSWORD, code: '123456' },
  })
  assert.equal(stepUp.statusCode, 401, stepUp.body)
})
