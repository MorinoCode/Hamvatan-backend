import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'

// سخت‌سازی پنل: نقش مدیریتی بدون 2FA فعال وارد پنل نمی‌شود و عملیات حساس
// (تغییر نقش/وضعیت، خروجی CSV) پنجره‌ی تأیید مجدد می‌خواهند.
process.env.AUTH_REQUIRE_PRIVILEGED_2FA = 'true'

const { buildApp } = await import('../src/app.js')
const { config } = await import('../src/config.js')
const { closePool, query } = await import('../src/db/pool.js')
const { totpFor } = await import('../src/lib/twoFactor.js')

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const adminEmail = `hardening-admin-${runId}@example.test`
const memberEmail = `hardening-member-${runId}@example.test`
const password = 'HardeningPass123!'

let app
let adminCookie
let memberId
let secret

function call(method, url, { payload, cookie = adminCookie, ip = '198.51.100.81' } = {}) {
  return app.inject({
    method,
    url,
    headers: { origin: ORIGIN },
    remoteAddress: ip,
    ...(payload ? { payload } : {}),
    ...(cookie ? { cookies: { tillsamans_sid: cookie } } : {}),
  })
}

function currentCode() {
  return totpFor(secret, adminEmail).generate()
}

function signup(email, ip) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: ip,
    payload: { displayName: 'آزمون سخت‌سازی', email, password },
  })
}

before(async () => {
  assert.equal(config.auth.requirePrivilegedTwoFactor, true)
  app = await buildApp({ logger: false })

  const admin = await signup(adminEmail, '198.51.100.80')
  assert.equal(admin.statusCode, 201, admin.body)
  adminCookie = admin.cookies.find((item) => item.name === 'tillsamans_sid')?.value
  assert.ok(adminCookie, 'کوکی نشست مدیر ساخته شد')

  const member = await signup(memberEmail, '198.51.100.80')
  assert.equal(member.statusCode, 201, member.body)

  await query("UPDATE users SET role = 'admin', email_verified_at = COALESCE(email_verified_at, now()) WHERE email = $1", [adminEmail])
  await query("UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE email = $1", [memberEmail])
  const { rows } = await query('SELECT id FROM users WHERE email = $1', [memberEmail])
  memberId = String(rows[0].id)
})

after(async () => {
  await query('DELETE FROM users WHERE email = ANY($1::text[])', [[adminEmail, memberEmail]])
  await app.close()
  await closePool()
  delete process.env.AUTH_REQUIRE_PRIVILEGED_2FA
})

test('مدیر بدون 2FA به مسیرهای پنل دسترسی ندارد ولی می‌تواند ثبت‌نام 2FA را کامل کند', async () => {
  const me = await call('GET', '/api/auth/me')
  assert.equal(me.statusCode, 200)
  assert.equal(me.json().user.twoFactorEnabled, false)

  const blocked = await call('GET', '/api/admin/team')
  assert.equal(blocked.statusCode, 403)
  assert.equal(blocked.json().code, 'two_factor_enrollment_required')

  const status = await call('GET', '/api/auth/2fa/status')
  assert.equal(status.statusCode, 200, 'مسیر ثبت 2FA باز است')

  const setup = await call('POST', '/api/auth/2fa/setup')
  assert.equal(setup.statusCode, 200, setup.body)
  secret = setup.json().secret
  assert.ok(secret)

  const enabled = await call('POST', '/api/auth/2fa/enable', {
    payload: { code: totpFor(secret, adminEmail).generate({ timestamp: Date.now() - 30_000 }) },
  })
  assert.equal(enabled.statusCode, 200, enabled.body)
  adminCookie = enabled.cookies.find((item) => item.name === 'tillsamans_sid')?.value ?? adminCookie

  // همان نشست، بدون خروج دوباره، حالا پنل باز می‌شود.
  const allowed = await call('GET', '/api/admin/team')
  assert.equal(allowed.statusCode, 200, allowed.body)
})

test('تغییر نقش بدون تأیید مجدد هویت رد می‌شود و با رمز + کد عبور می‌کند', async () => {
  const before = await call('PATCH', `/api/admin/team/${memberId}`, {
    payload: { role: 'moderator', version: 1 },
  })
  assert.equal(before.statusCode, 403)
  assert.equal(before.json().code, 'step_up_required')

  const wrongPassword = await call('POST', '/api/auth/step-up', {
    payload: { password: 'WrongPassword123', code: currentCode() },
  })
  assert.equal(wrongPassword.statusCode, 401)
  assert.equal(wrongPassword.json().code, 'invalid_credentials')

  const wrongCode = await call('POST', '/api/auth/step-up', {
    payload: { password, code: '000000' },
  })
  assert.equal(wrongCode.statusCode, 401)

  const stepUp = await call('POST', '/api/auth/step-up', {
    payload: { password, code: currentCode() },
  })
  assert.equal(stepUp.statusCode, 200, stepUp.body)
  assert.equal(stepUp.json().stepUpMinutes, config.auth.stepUpMinutes)

  const me = await call('GET', '/api/auth/me')
  assert.ok(me.json().user.stepUpUntil, 'پنجره‌ی تأیید روی نشست ثبت شد')

  const changed = await call('PATCH', `/api/admin/team/${memberId}`, {
    payload: { role: 'moderator', version: 1 },
  })
  assert.equal(changed.statusCode, 200, changed.body)

  const { rows } = await query('SELECT role FROM users WHERE id = $1', [memberId])
  assert.equal(rows[0].role, 'moderator')
})

test('خروجی CSV هم تأیید مجدد می‌خواهد و بعد از انقضای پنجره دوباره رد می‌شود', async () => {
  const csv = await call('GET', '/api/admin/reports/ads/export.csv')
  assert.equal(csv.statusCode, 200, csv.body.slice(0, 120))
  assert.match(csv.headers['content-type'], /text\/csv/)

  await query(
    `UPDATE user_sessions SET step_up_until = now() - interval '1 minute'
      WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
    [adminEmail],
  )

  const expired = await call('GET', '/api/admin/reports/ads/export.csv')
  assert.equal(expired.statusCode, 403)
  assert.equal(expired.json().code, 'step_up_required')
})

test('نقش finance در پروداکشن بدون 2FA پشت گارد /api/admin/* قفل نمی‌شود ولی moderator قفل می‌شود', async () => {
  const { requireRole } = await import('../src/lib/authGuard.js')
  const guard = requireRole('admin', 'moderator', 'finance')

  await assert.doesNotReject(() =>
    guard({ authUser: { id: '1', role: 'finance', twoFactorEnabled: false } }),
  )
  await assert.rejects(
    () => guard({ authUser: { id: '2', role: 'moderator', twoFactorEnabled: false } }),
    { code: 'two_factor_enrollment_required' },
  )
  await assert.doesNotReject(() =>
    guard({ authUser: { id: '2', role: 'moderator', twoFactorEnabled: true } }),
  )
})
