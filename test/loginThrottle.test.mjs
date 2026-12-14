import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'

const { buildApp } = await import('../src/app.js')
const { config } = await import('../src/config.js')
const { closePool, query } = await import('../src/db/pool.js')
const {
  lockMinutesFor,
  loginThrottleKey,
  progressiveDelayMs,
} = await import('../src/lib/loginThrottle.js')

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const email = `throttle-${runId}@example.test`
const password = 'ThrottlePass123!'

let app

function login(ip, payload = { email, password: 'WrongPass123!' }) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { origin: ORIGIN },
    remoteAddress: ip,
    payload,
  })
}

before(async () => {
  app = await buildApp({ logger: false })
  await query('DELETE FROM login_throttles WHERE email_hash = $1', [loginThrottleKey(email)])
})

after(async () => {
  await query('DELETE FROM users WHERE email = $1', [email])
  await query('DELETE FROM login_throttles WHERE email_hash = $1', [loginThrottleKey(email)])
  await app.close()
  await closePool()
})

test('کلید ایمیل hash پایدار و بی‌حساس به بزرگی حروف است', () => {
  assert.equal(loginThrottleKey(' User@Example.TEST '), loginThrottleKey('user@example.test'))
  assert.match(loginThrottleKey(email), /^[0-9a-f]{64}$/)
  assert.notEqual(loginThrottleKey('a@example.test'), loginThrottleKey('b@example.test'))
})

test('قفل نمایی است و سقف دارد', () => {
  const max = config.auth.maxFailedLogins
  const base = config.auth.lockMinutes
  assert.equal(lockMinutesFor({ failures: max - 1 }), 0, 'زیر آستانه قفل نمی‌شود')
  assert.equal(lockMinutesFor({ failures: max }), base)
  assert.equal(lockMinutesFor({ failures: max * 2 }), base * 2)
  assert.equal(lockMinutesFor({ failures: max * 100 }), config.auth.maxLockMinutes)
})

test('تأخیر تدریجی برای تلاش اول صفر است و رشد می‌کند', () => {
  assert.equal(progressiveDelayMs({ failures: 1 }), 0)
  assert.equal(progressiveDelayMs({ failures: 2 }), config.auth.progressiveDelayMs)
  assert.equal(progressiveDelayMs({ failures: 100 }), config.auth.maxProgressiveDelayMs)
})

test('ایمیل ناموجود هم بعد از چند شکست از هر IP دیگری قفل می‌شود', async () => {
  const max = config.auth.maxFailedLogins
  let last
  for (let attempt = 1; attempt <= max; attempt += 1) {
    last = await login('203.0.113.55')
    if (attempt < max) {
      assert.equal(last.statusCode, 401, `تلاش ${attempt} باید ۴۰۱ باشد`)
      assert.equal(last.json().code, 'invalid_credentials')
    }
  }

  assert.equal(last.statusCode, 429, last.body)
  assert.equal(last.json().code, 'too_many_attempts')
  assert.ok(Number(last.headers['retry-after']) > 0)

  // IP دیگر: قفل بر اساس حساب است، نه IP.
  const otherIp = await login('203.0.113.99')
  assert.equal(otherIp.statusCode, 429, 'credential stuffing از IP دیگر هم رد می‌شود')
  assert.equal(otherIp.json().code, 'too_many_attempts')

  const { rows } = await query(
    'SELECT failures, locked_until FROM login_throttles WHERE email_hash = $1',
    [loginThrottleKey(email)],
  )
  assert.equal(Number(rows[0].failures), max)
  assert.ok(rows[0].locked_until)
})

test('ثبت‌نام روی ایمیل قفل‌شده قفل قبلی را پاک می‌کند', async () => {
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.77',
    payload: { displayName: 'کاربر محدودسازی', email, password },
  })
  assert.equal(signup.statusCode, 201, signup.body)

  const ok = await login('203.0.113.77', { email, password })
  assert.equal(ok.statusCode, 200, ok.body)
})

test('بعد از یک روز سکوت شمارنده از نو شروع می‌شود', async () => {
  await query(
    `UPDATE login_throttles
        SET failures = $2, locked_until = NULL, updated_at = now() - interval '2 days'
      WHERE email_hash = $1`,
    [loginThrottleKey(email), config.auth.maxFailedLogins * 3],
  )

  const { registerLoginFailure } = await import('../src/lib/loginThrottle.js')
  const outcome = await registerLoginFailure({ email })
  assert.equal(outcome.failures, 1)
  assert.equal(outcome.lockedUntil, null)
})

test('قفل منقضی‌شده ورود را نمی‌بندد و رمز درست آن را پاک می‌کند', async () => {
  await query(
    `UPDATE login_throttles
        SET failures = $2, locked_until = now() - interval '1 minute', updated_at = now()
      WHERE email_hash = $1`,
    [loginThrottleKey(email), config.auth.maxFailedLogins],
  )

  const ok = await login('203.0.113.78', { email, password })
  assert.equal(ok.statusCode, 200, ok.body)

  const { rows } = await query(
    'SELECT count(*)::int AS count FROM login_throttles WHERE email_hash = $1',
    [loginThrottleKey(email)],
  )
  assert.equal(rows[0].count, 0, 'ورود موفق شمارنده را پاک می‌کند')
})
