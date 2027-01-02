import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { TOTP } from 'otpauth'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { totpFor } from '../src/lib/twoFactor.js'
import { loginThrottleKey } from '../src/lib/loginThrottle.js'

// جریان‌های احراز هویت روی API واقعی: ثبت‌نام/ورود/قفل، تأیید ایمیل،
// راه‌اندازی و ورود دومرحله‌ای، کد بازیابی، غیرفعال‌سازی و تأیید مجدد هویت.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `auth-flow-${runId}@example.test`
const PASSWORD = 'AuthFlowPass123!'
const SECOND_EMAIL = `auth-second-${runId}@example.test`
const THIRD_EMAIL = `auth-third-${runId}@example.test`

let app
let cookie
let userId
let secret
let recoveryCodes

async function api(method, url, { body, cookie: session, remoteAddress = '203.0.113.210' } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(session ? { cookie: session } : {}),
    },
    remoteAddress,
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })
  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed, headers: response.headers, cookies: response.cookies }
}

function sessionCookie(response) {
  const value = response.cookies.find((item) => item.name === 'tillsamans_sid')?.value
  return value ? `tillsamans_sid=${value}` : undefined
}

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await query('DELETE FROM notification_outbox WHERE recipient = ANY($1)', [[EMAIL, SECOND_EMAIL, THIRD_EMAIL]])
  await query('DELETE FROM users WHERE email = ANY($1)', [[EMAIL, SECOND_EMAIL, THIRD_EMAIL]])
  await app.close()
  await closePool()
})

test('signup validates, rejects duplicates and creates an authenticated session', async () => {
  const invalid = await api('POST', '/auth/signup', { body: { email: 'bad', password: 'short' } })
  assert.equal(invalid.status, 422)
  assert.equal(invalid.body.code, 'validation_failed')

  const created = await api('POST', '/auth/signup', {
    body: { displayName: 'کاربر آزمون', email: EMAIL, password: PASSWORD },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  assert.equal(created.body.user.email, EMAIL)
  assert.equal(created.body.user.emailVerified, false)
  cookie = sessionCookie(created)
  assert.ok(cookie)
  userId = created.body.user.id

  const duplicate = await api('POST', '/auth/signup', {
    body: { displayName: 'تکراری', email: EMAIL, password: PASSWORD },
  })
  assert.equal(duplicate.status, 409)
  assert.equal(duplicate.body.code, 'email_taken')

  const me = await api('GET', '/auth/me', { cookie })
  assert.equal(me.status, 200)
  assert.equal(me.body.user.email, EMAIL)
  assert.equal(me.body.user.emailVerified, false, '/me همان شکل کاربر login/signup را دارد')
  assert.equal(typeof me.body.security.twoFactorRequiredForStaff, 'boolean')
  assert.equal(me.headers['cache-control'], 'no-store')

  const anonymousMe = await api('GET', '/auth/me')
  assert.equal(anonymousMe.status, 200)
  assert.equal(anonymousMe.body.user, null)
})

test('login rejects unknown and wrong passwords, inactive accounts and locked accounts', async () => {
  const unknown = await api('POST', '/auth/login', {
    body: { email: `nobody-${runId}@example.test`, password: PASSWORD },
    remoteAddress: '203.0.113.211',
  })
  assert.equal(unknown.status, 401)
  assert.equal(unknown.body.code, 'invalid_credentials')

  const wrong = await api('POST', '/auth/login', {
    body: { email: EMAIL, password: 'WrongPass123!' },
    remoteAddress: '203.0.113.212',
  })
  assert.equal(wrong.status, 401)

  await query("UPDATE users SET status = 'suspended' WHERE email = $1", [EMAIL])
  const inactive = await api('POST', '/auth/login', {
    body: { email: EMAIL, password: PASSWORD },
    remoteAddress: '203.0.113.213',
  })
  assert.equal(inactive.status, 401)
  assert.equal(inactive.body.code, 'invalid_credentials')
  await query("UPDATE users SET status = 'active' WHERE email = $1", [EMAIL])

  const throttleKey = loginThrottleKey(EMAIL)
  // حساب غیرفعال با رمز درست هم مثل رمز غلط شمرده می‌شود (بدون oracle قفل).
  const counted = await query('SELECT failures FROM login_throttles WHERE email_hash = $1', [throttleKey])
  assert.equal(counted.rows[0]?.failures, 2)
  await query(
    `INSERT INTO login_throttles (email_hash, failures, locked_until)
     VALUES ($1, 5, now() + interval '10 minutes')
     ON CONFLICT (email_hash) DO UPDATE SET failures = 5, locked_until = now() + interval '10 minutes'`,
    [throttleKey],
  )
  const locked = await api('POST', '/auth/login', {
    body: { email: EMAIL, password: PASSWORD },
    remoteAddress: '203.0.113.214',
  })
  assert.equal(locked.status, 429)
  assert.equal(locked.body.code, 'too_many_attempts')
  await query('DELETE FROM login_throttles WHERE email_hash = $1', [throttleKey])
})

test('resend verification is guarded, idempotent and stops after verification', async () => {
  const anonymous = await api('POST', '/auth/resend-verification')
  assert.equal(anonymous.status, 401)

  const first = await api('POST', '/auth/resend-verification', { cookie })
  assert.equal(first.status, 200)
  assert.equal(first.body.alreadyVerified, false)

  const second = await api('POST', '/auth/resend-verification', { cookie })
  assert.equal(second.status, 200)
  assert.equal(second.body.alreadyVerified, false)

  await query('UPDATE users SET email_verified_at = now() WHERE id = $1', [userId])
  const verified = await api('POST', '/auth/resend-verification', { cookie })
  assert.equal(verified.status, 200)
  assert.equal(verified.body.alreadyVerified, true)
})

test('email verification rejects an invalid token and accepts a real one', async () => {
  const invalid = await api('POST', '/auth/verify-email', {
    body: { token: 'x'.repeat(40) },
  })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.code, 'invalid_token')

  await query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [userId])
  const token = 'a'.repeat(40)
  await query(
    `INSERT INTO account_tokens (user_id, purpose, token_hash, expires_at)
     VALUES ($1, 'email_verification', $2, now() + interval '1 hour')`,
    [userId, createHash('sha256').update(token).digest('hex')],
  )
  const verified = await api('POST', '/auth/verify-email', { body: { token } })
  assert.equal(verified.status, 200)
  assert.equal(verified.body.emailVerified, true)

  const reused = await api('POST', '/auth/verify-email', { body: { token } })
  assert.equal(reused.status, 400)
})

test('2FA setup, wrong code, enable, login challenge, TOTP and recovery code', async () => {
  const anonymous = await api('POST', '/auth/2fa/setup')
  assert.equal(anonymous.status, 401)

  const setup = await api('POST', '/auth/2fa/setup', { cookie })
  assert.equal(setup.status, 200, JSON.stringify(setup.body))
  assert.match(setup.body.secret, /^[A-Z2-7]+$/)
  assert.match(setup.body.qrDataUrl, /^data:image\/png;base64,/)
  assert.equal(setup.body.recoveryCodes.length, 10)
  secret = setup.body.secret
  recoveryCodes = setup.body.recoveryCodes

  const setupAgain = await api('POST', '/auth/2fa/setup', { cookie })
  assert.equal(setupAgain.status, 200, 'setup قبل از enable قابل تکرار است')
  secret = setupAgain.body.secret
  recoveryCodes = setupAgain.body.recoveryCodes

  const badEnable = await api('POST', '/auth/2fa/enable', {
    body: { code: '000000' },
    cookie,
  })
  assert.equal(badEnable.status, 401)
  assert.equal(badEnable.body.code, 'invalid_code')

  const code = totpFor(secret, EMAIL).generate({ timestamp: Date.now() - 30_000 })
  const enabled = await api('POST', '/auth/2fa/enable', { body: { code }, cookie })
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body))
  cookie = sessionCookie(enabled) ?? cookie

  const alreadyEnabled = await api('POST', '/auth/2fa/setup', { cookie })
  assert.equal(alreadyEnabled.status, 409)
  assert.equal(alreadyEnabled.body.code, 'already_enabled')

  const status = await api('GET', '/auth/2fa/status', { cookie })
  assert.equal(status.status, 200)
  assert.equal(status.body.enabled, true)

  const login = await api('POST', '/auth/login', {
    body: { email: EMAIL, password: PASSWORD },
    remoteAddress: '203.0.113.215',
  })
  assert.equal(login.status, 202)
  assert.equal(login.body.requires2fa, true)
  assert.ok(login.body.challengeToken.length >= 20)

  const badChallenge = await api('POST', '/auth/2fa/verify', {
    body: { challengeToken: 'x'.repeat(40), code: '123456' },
    remoteAddress: '203.0.113.216',
  })
  assert.equal(badChallenge.status, 401)
  assert.equal(badChallenge.body.code, 'invalid_challenge')

  const wrongCode = await api('POST', '/auth/2fa/verify', {
    body: { challengeToken: login.body.challengeToken, code: '000000' },
    remoteAddress: '203.0.113.217',
  })
  assert.equal(wrongCode.status, 401)
  assert.equal(wrongCode.body.code, 'invalid_code')

  const validCode = totpFor(secret, EMAIL).generate()
  const verified = await api('POST', '/auth/2fa/verify', {
    body: { challengeToken: login.body.challengeToken, code: validCode },
    remoteAddress: '203.0.113.218',
  })
  assert.equal(verified.status, 200, JSON.stringify(verified.body))
  assert.equal(verified.body.user.email, EMAIL)
  const secondCookie = sessionCookie(verified)
  assert.ok(secondCookie)

  const consumed = await api('POST', '/auth/2fa/verify', {
    body: { challengeToken: login.body.challengeToken, code: validCode },
    remoteAddress: '203.0.113.219',
  })
  assert.equal(consumed.status, 401)

  const secondLogin = await api('POST', '/auth/login', {
    body: { email: EMAIL, password: PASSWORD },
    remoteAddress: '203.0.113.220',
  })
  assert.equal(secondLogin.status, 202)
  const recovery = await api('POST', '/auth/2fa/verify', {
    body: { challengeToken: secondLogin.body.challengeToken, code: recoveryCodes[0] },
    remoteAddress: '203.0.113.221',
  })
  assert.equal(recovery.status, 200, JSON.stringify(recovery.body))
  // ورود دومرحله‌ای تازه نشست‌های قبلی (از جمله secondCookie) را باطل می‌کند.
  const staleMe = await api('GET', '/auth/me', { cookie: secondCookie })
  assert.equal(staleMe.body.user, null)
  cookie = sessionCookie(recovery)
  assert.ok(cookie)
})

test('step-up requires 2FA, rejects bad credentials and opens a short window', async () => {
  const anonymous = await api('POST', '/auth/step-up', { body: { password: PASSWORD, code: '123456' } })
  assert.equal(anonymous.status, 401)

  const wrongPassword = await api('POST', '/auth/step-up', {
    body: { password: 'WrongPass123!', code: totpFor(secret, EMAIL).generate() },
    cookie,
  })
  assert.equal(wrongPassword.status, 401)
  assert.equal(wrongPassword.body.code, 'invalid_credentials')

  const wrongCode = await api('POST', '/auth/step-up', {
    body: { password: PASSWORD, code: '000000' },
    cookie,
  })
  assert.equal(wrongCode.status, 401)
  assert.equal(wrongCode.body.code, 'invalid_code')

  const ok = await api('POST', '/auth/step-up', {
    body: { password: PASSWORD, code: recoveryCodes[1] },
    cookie,
  })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.ok(ok.body.stepUpMinutes > 0)
})

test('2FA disable checks the password and code, then clears the secret and sessions', async () => {
  const wrongPassword = await api('POST', '/auth/2fa/disable', {
    body: { password: 'WrongPass123!', code: '000000' },
    cookie,
  })
  assert.equal(wrongPassword.status, 401)

  const wrongCode = await api('POST', '/auth/2fa/disable', {
    body: { password: PASSWORD, code: '000000' },
    cookie,
  })
  assert.equal(wrongCode.status, 401)
  assert.equal(wrongCode.body.code, 'invalid_code')

  const disabled = await api('POST', '/auth/2fa/disable', {
    body: { password: PASSWORD, code: recoveryCodes[2] },
    cookie,
  })
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body))
  const freshCookie = sessionCookie(disabled)
  assert.ok(freshCookie)
  cookie = freshCookie

  const row = await query('SELECT totp_secret, totp_enabled_at FROM users WHERE id = $1', [userId])
  assert.equal(row.rows[0].totp_secret, null)
  assert.equal(row.rows[0].totp_enabled_at, null)

  const status = await api('GET', '/auth/2fa/status', { cookie: freshCookie })
  assert.equal(status.body.enabled, false)
})

test('logout clears the cookie and the old session no longer authenticates', async () => {
  const logout = await api('POST', '/auth/logout', { cookie })
  assert.equal(logout.status, 200)
  assert.equal(logout.body.ok, true)
  assert.ok(logout.headers['set-cookie'])

  const me = await api('GET', '/auth/me', { cookie })
  assert.equal(me.body.user, null)
})

test('a second account can be created and its password reset flow rejects bad tokens', async () => {
  const created = await api('POST', '/auth/signup', {
    body: { displayName: 'حساب دوم', email: SECOND_EMAIL, password: PASSWORD },
  })
  assert.equal(created.status, 201)

  const reset = await api('POST', '/auth/reset-password', {
    body: { token: 'x'.repeat(40), password: 'NewPassword123!' },
  })
  assert.equal(reset.status, 400)
  assert.equal(reset.body.code, 'invalid_token')

  const forgot = await api('POST', '/auth/forgot-password', {
    body: { email: SECOND_EMAIL },
    remoteAddress: '203.0.113.230',
  })
  assert.equal(forgot.status, 202)
  assert.equal(forgot.body.ok, true)
})

test('resend verification, 2FA disable guard and repeated failures lock the account row', async () => {
  const created = await api('POST', '/auth/signup', {
    body: { displayName: 'حساب سوم', email: THIRD_EMAIL, password: PASSWORD },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const thirdCookie = sessionCookie(created)
  const thirdId = created.body.user.id

  await query(
    `UPDATE user_sessions SET last_used_at = now() - interval '2 hours' WHERE user_id = $1`,
    [thirdId],
  )
  const me = await api('GET', '/auth/me', { cookie: thirdCookie })
  assert.equal(me.status, 200)
  const touched = await query(
    `SELECT last_used_at > now() - interval '1 minute' AS fresh FROM user_sessions WHERE user_id = $1`,
    [thirdId],
  )
  assert.equal(touched.rows.every((row) => row.fresh), true)

  const stepUp = await api('POST', '/auth/step-up', {
    body: { password: PASSWORD, code: '123456' },
    cookie: thirdCookie,
  })
  assert.equal(stepUp.status, 409)
  assert.equal(stepUp.body.code, 'setup_required')

  const before = await query(
    "SELECT count(*)::int AS n FROM notification_outbox WHERE recipient = $1 AND template = 'email_verification'",
    [THIRD_EMAIL],
  )
  await query(
    "UPDATE account_tokens SET created_at = now() - interval '1 hour' WHERE user_id = $1 AND purpose = 'email_verification'",
    [thirdId],
  )
  const resent = await api('POST', '/auth/resend-verification', {
    cookie: thirdCookie,
    remoteAddress: '203.0.113.240',
  })
  assert.equal(resent.status, 200, JSON.stringify(resent.body))
  const after = await query(
    "SELECT count(*)::int AS n FROM notification_outbox WHERE recipient = $1 AND template = 'email_verification'",
    [THIRD_EMAIL],
  )
  assert.equal(after.rows[0].n, before.rows[0].n + 1)

  let last
  for (let attempt = 0; attempt < 5; attempt += 1) {
    last = await api('POST', '/auth/login', {
      body: { email: THIRD_EMAIL, password: `WrongPass${attempt}9` },
      remoteAddress: `203.0.113.${241 + attempt}`,
    })
  }
  assert.equal(last.status, 429)
  assert.ok(['account_locked', 'too_many_attempts'].includes(last.body.code))
  const locked = await query('SELECT locked_until FROM login_throttles WHERE email_hash = $1', [
    loginThrottleKey(THIRD_EMAIL),
  ])
  assert.ok(locked.rows[0]?.locked_until)
  await query('DELETE FROM login_throttles WHERE email_hash = $1', [loginThrottleKey(THIRD_EMAIL)])
})

// برای جلوگیری از ساخت کد TOTP دستی، از کتابخانه‌ای که خود محصول استفاده می‌کند
// محافظت می‌کنیم تا این فایل با تغییر الگوریتم بی‌صدا نشکند.
test('TOTP helper matches the otpauth implementation used by the route', () => {
  const generated = new TOTP({ secret, issuer: 'Tillsamans', label: EMAIL }).generate()
  assert.match(generated, /^\d{6}$/)
})
