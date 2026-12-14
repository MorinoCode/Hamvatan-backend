import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closePool, query } from '../src/db/pool.js'
import { dispatchOutboxBatch } from '../src/lib/outbox.js'

// بازیابی حساب: تأیید ایمیل و فراموشی رمز با توکن یک‌بارمصرف. ایمیل از همان
// outbox می‌آید (transport پیش‌فرض فقط لاگ است)، پس تست با transport ضبط‌کننده
// لینک را می‌خواند — بدون خواندن هیچ راز ذخیره‌شده در دیتابیس.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const password = 'RateLimitPass123!'
const newPassword = 'FreshStrongPass456!'

let app
const createdEmails = []

function emailFor(name) {
  const email = `recover-${name}-${runId}@example.test`
  createdEmails.push(email)
  return email
}

async function signup(email, ip) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: ip,
    payload: { displayName: 'آزمون بازیابی', email, password },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.cookies.find((item) => item.name === 'tillsamans_sid')?.value
}

function post(url, { ip, payload, cookie }) {
  return app.inject({
    method: 'POST',
    url,
    headers: { origin: ORIGIN },
    remoteAddress: ip,
    ...(payload ? { payload } : {}),
    ...(cookie ? { cookies: { tillsamans_sid: cookie } } : {}),
  })
}

/** ردیف queued را با transport ضبط‌کننده می‌فرستد و پیام ارسال‌شده را برمی‌گرداند. */
async function deliverPending(email, template) {
  const { rows } = await query(
    `SELECT id FROM notification_outbox
      WHERE recipient = $1 AND template = $2 AND status = 'queued'
      ORDER BY id DESC LIMIT 1`,
    [email, template],
  )
  assert.ok(rows[0], `ردیف queued برای قالب ${template} وجود دارد`)

  const calls = []
  const result = await dispatchOutboxBatch({
    transport: {
      name: 'capture',
      async send(message) {
        calls.push(message)
      },
    },
    onlyIds: [String(rows[0].id)],
  })
  assert.equal(result.sent, 1)
  assert.equal(calls.length, 1)
  return { id: String(rows[0].id), message: calls[0] }
}

function tokenFrom(text) {
  const match = /[?&]token=([A-Za-z0-9_-]+)/.exec(String(text))
  assert.ok(match, 'لینک ایمیل حاوی توکن است')
  return match[1]
}

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await query('DELETE FROM notification_outbox WHERE recipient = ANY($1::text[])', [createdEmails])
  await query('DELETE FROM users WHERE email = ANY($1::text[])', [createdEmails])
  await app.close()
  await closePool()
})

test('ثبت‌نام ایمیل تأیید می‌فرستد؛ توکن یک‌بارمصرف است و از صف پاک می‌شود', async () => {
  const email = emailFor('verify')
  const ip = '198.51.100.71'
  await signup(email, ip)

  const delivered = await deliverPending(email, 'email_verification')
  assert.match(delivered.message.subject, /تأیید ایمیل/)
  assert.match(delivered.message.text, /\/verify-email\?token=/)
  const token = tokenFrom(delivered.message.text)

  // پس از ارسال موفق، payload (که توکن داشت) از جدول صف پاک می‌شود.
  const { rows: outboxRows } = await query('SELECT payload FROM notification_outbox WHERE id = $1', [delivered.id])
  assert.deepEqual(outboxRows[0].payload, {})

  const verified = await post('/api/auth/verify-email', { ip, payload: { token } })
  assert.equal(verified.statusCode, 200, verified.body)
  assert.equal(verified.json().emailVerified, true)

  const { rows: users } = await query('SELECT email_verified_at FROM users WHERE email = $1', [email])
  assert.ok(users[0].email_verified_at, 'زمان تأیید ثبت شد')

  const reuse = await post('/api/auth/verify-email', { ip, payload: { token } })
  assert.equal(reuse.statusCode, 400)
  assert.equal(reuse.json().code, 'invalid_token')
})

test('فراموشی رمز برای ایمیل ناشناس هم ۲۰۲ می‌دهد و چیزی صف نمی‌کند', async () => {
  const email = emailFor('unknown')
  const response = await post('/api/auth/forgot-password', { ip: '198.51.100.72', payload: { email } })
  assert.equal(response.statusCode, 202)
  assert.deepEqual(response.json(), { ok: true })

  const { rows } = await query('SELECT count(*)::int AS queued FROM notification_outbox WHERE recipient = $1', [email])
  assert.equal(rows[0].queued, 0, 'برای ایمیل ناموجود اعلانی ساخته نمی‌شود')
})

test('بازیابی رمز، رمز را عوض می‌کند، نشست‌های قبلی را باطل و توکن را یک‌بارمصرف می‌کند', async () => {
  const email = emailFor('reset')
  const ip = '198.51.100.73'
  const cookie = await signup(email, ip)

  const requested = await post('/api/auth/forgot-password', { ip, payload: { email } })
  assert.equal(requested.statusCode, 202)

  const delivered = await deliverPending(email, 'password_reset')
  assert.match(delivered.message.text, /\/reset-password\?token=/)
  const token = tokenFrom(delivered.message.text)

  const reset = await post('/api/auth/reset-password', { ip, payload: { token, password: newPassword } })
  assert.equal(reset.statusCode, 200, reset.body)

  // نشست قبلی (که ممکن است در دست مهاجم باشد) باطل شده است.
  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    remoteAddress: ip,
    cookies: { tillsamans_sid: cookie },
  })
  assert.equal(me.json().user, null)

  const oldLogin = await post('/api/auth/login', { ip, payload: { email, password } })
  assert.equal(oldLogin.statusCode, 401)

  const newLogin = await post('/api/auth/login', { ip, payload: { email, password: newPassword } })
  assert.equal(newLogin.statusCode, 200, newLogin.body)

  const reuse = await post('/api/auth/reset-password', { ip, payload: { token, password: 'AnotherPass789!' } })
  assert.equal(reuse.statusCode, 400)
  assert.equal(reuse.json().code, 'invalid_token')
})

test('ارسال دوباره‌ی تأیید ایمیل به فاصله‌ی حداقل احترام می‌گذارد', async () => {
  const email = emailFor('resend')
  const ip = '198.51.100.74'
  const cookie = await signup(email, ip)

  const first = await post('/api/auth/resend-verification', { ip, cookie })
  assert.equal(first.statusCode, 200)
  assert.equal(first.json().alreadyVerified, false)

  const { rows } = await query(
    "SELECT count(*)::int AS sent FROM notification_outbox WHERE recipient = $1 AND template = 'email_verification'",
    [email],
  )
  assert.equal(rows[0].sent, 1, 'درخواست تکراری داخل بازه‌ی حداقل، ایمیل دوباره صف نمی‌کند')

  const delivered = await deliverPending(email, 'email_verification')
  const verified = await post('/api/auth/verify-email', { ip, payload: { token: tokenFrom(delivered.message.text) } })
  assert.equal(verified.statusCode, 200)

  const afterVerify = await post('/api/auth/resend-verification', { ip, cookie })
  assert.equal(afterVerify.statusCode, 200)
  assert.equal(afterVerify.json().alreadyVerified, true)
})

test('فراموشی رمز سقف نرخ خودش را دارد و ۴۲۹ تمیز می‌دهد', async () => {
  const email = emailFor('ratelimit')
  const ip = '198.51.100.75'
  const limit = config.auth.forgotPasswordRateLimit.max

  for (let attempt = 1; attempt <= limit; attempt += 1) {
    const response = await post('/api/auth/forgot-password', { ip, payload: { email } })
    assert.equal(response.statusCode, 202, `درخواست ${attempt}: ${response.body}`)
  }

  const limited = await post('/api/auth/forgot-password', { ip, payload: { email } })
  assert.equal(limited.statusCode, 429)
  assert.equal(limited.json().code, 'rate_limited')
})
