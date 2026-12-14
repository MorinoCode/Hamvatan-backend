import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// محافظ‌های مسیرهای حساب: درخواست بدون نشست، حساب بدون راه‌اندازی 2FA و
// ورود با ایمیل ناشناخته. هر ادعا روی پاسخ واقعی API است.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `auth-branch-${runId}@example.test`
const PASSWORD = 'AuthBranchPass123'

let app
let cookie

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
    remoteAddress: '203.0.113.60',
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })
  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed }
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.61',
    payload: { displayName: `Auth ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  cookie = cookieOf(signup)
})

after(async () => {
  await query('DELETE FROM user_recovery_codes WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [
    EMAIL,
  ])
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

test('two-factor endpoints require a session', async () => {
  for (const [method, url, body] of [
    ['GET', '/api/auth/2fa/status'],
    ['POST', '/api/auth/2fa/setup'],
    ['POST', '/api/auth/2fa/enable', { code: '123456' }],
    ['POST', '/api/auth/2fa/disable', { password: PASSWORD, code: '123456' }],
    ['POST', '/api/auth/step-up', { password: PASSWORD, code: '123456' }],
  ]) {
    const response = await api(method, url, { body, auth: false })
    assert.equal(response.status, 401, `${method} ${url} -> ${response.status}`)
  }
})

test('enabling two-factor before setup reports setup_required', async () => {
  const response = await api('POST', '/api/auth/2fa/enable', { body: { code: '123456' } })
  assert.equal(response.status, 409, JSON.stringify(response.body))
  assert.equal(response.body.code, 'setup_required')
})

test('status is disabled for a fresh account and setup issues a secret', async () => {
  const status = await api('GET', '/api/auth/2fa/status')
  assert.equal(status.status, 200)
  assert.equal(status.body.enabled, false)

  const setup = await api('POST', '/api/auth/2fa/setup')
  assert.equal(setup.status, 200, JSON.stringify(setup.body))
  assert.ok(setup.body.secret)
  assert.ok(setup.body.otpauthUrl.startsWith('otpauth://'))
  assert.ok(Array.isArray(setup.body.recoveryCodes))

  // راه‌اندازی دوباره پیش از «فعال‌سازی» مجاز است و secret را بازتولید می‌کند.
  const second = await api('POST', '/api/auth/2fa/setup')
  assert.equal(second.status, 200, JSON.stringify(second.body))
  assert.ok(second.body.secret)

  const badCode = await api('POST', '/api/auth/2fa/enable', { body: { code: '000000' } })
  assert.equal(badCode.status, 401, JSON.stringify(badCode.body))
})

test('step-up before enabling two-factor reports setup_required', async () => {
  const { rows } = await query('SELECT id FROM users WHERE email = $1', [EMAIL])
  await query('UPDATE users SET totp_secret = NULL WHERE id = $1', [rows[0].id])
  const response = await api('POST', '/api/auth/step-up', {
    body: { password: PASSWORD, code: '123456' },
  })
  assert.equal(response.status, 409, JSON.stringify(response.body))
  assert.equal(response.body.code, 'setup_required')
})

test('disable rejects a wrong password even with a setup secret', async () => {
  const response = await api('POST', '/api/auth/2fa/disable', {
    body: { password: 'WrongPassword123', code: '123456' },
  })
  assert.equal(response.status, 401, JSON.stringify(response.body))
  assert.equal(response.body.code, 'invalid_credentials')
})

test('login with an unknown email is rejected without leaking the account', async () => {
  const response = await api('POST', '/api/auth/login', {
    body: { email: `missing-${runId}@example.test`, password: PASSWORD },
    auth: false,
  })
  assert.equal(response.status, 401, JSON.stringify(response.body))
})

test('login for a disabled 2FA account asks for the code', async () => {
  const { rows } = await query('SELECT id FROM users WHERE email = $1', [EMAIL])
  await query("UPDATE users SET totp_secret = 'JBSWY3DPEHPK3PXP', totp_enabled_at = now() WHERE id = $1", [
    rows[0].id,
  ])
  const response = await api('POST', '/api/auth/login', {
    body: { email: EMAIL, password: PASSWORD },
    auth: false,
  })
  // پاسخ چالش دومرحله‌ای، نه نشست کامل.
  assert.equal(response.status, 202, JSON.stringify(response.body))
  assert.equal(response.body.requires2fa, true, JSON.stringify(response.body))
  assert.ok(response.body.challengeToken)
})
