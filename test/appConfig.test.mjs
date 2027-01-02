import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { compareSemver, evaluateAppVersion, invalidateAppConfigCache } from '../src/lib/appVersion.js'
import { totpFor } from '../src/lib/twoFactor.js'

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `appcfg-admin-${runId}@example.test`
const MOD_EMAIL = `appcfg-mod-${runId}@example.test`
const PASSWORD = 'AppConfigPass123!'

let app
let adminCookie
let adminCsrf
let modCookie
let modCsrf

async function signup(email, role) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { displayName: 'آزمون نسخه اپ', email, password: PASSWORD },
  })
  assert.equal(res.statusCode, 201, res.body)
  if (role !== 'member') {
    await query('UPDATE users SET role = $1 WHERE email = $2', [role, email])
  }
  const cookie = res.cookies.find((c) => c.name === 'tillsamans_sid')?.value
  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { origin: ORIGIN },
    cookies: { tillsamans_sid: cookie },
  })
  const csrf = me.cookies.find((c) => c.name === 'tillsamans_csrf')?.value
  return { cookie, csrf }
}

before(async () => {
  app = await buildApp({ logger: false })
  const admin = await signup(ADMIN_EMAIL, 'admin')
  adminCookie = admin.cookie
  adminCsrf = admin.csrf
  const mod = await signup(MOD_EMAIL, 'moderator')
  modCookie = mod.cookie
  modCsrf = mod.csrf
})

after(async () => {
  await query(
    `UPDATE app_config
        SET min_supported_version = '0.1.0',
            latest_version = '0.1.0',
            store_url = NULL,
            maintenance = false,
            maintenance_message = NULL
      WHERE platform IN ('ios', 'android')`,
  )
  invalidateAppConfigCache()
  await query('DELETE FROM users WHERE email = ANY($1::text[])', [[ADMIN_EMAIL, MOD_EMAIL]])
  await app.close()
  await closePool()
})

test('compareSemver and evaluateAppVersion classify ok, soft, force and maintenance', () => {
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0)
  assert.equal(compareSemver('1.2.0', '1.10.0'), -1)
  assert.equal(compareSemver('2.0.0', '1.9.9'), 1)
  assert.equal(compareSemver('invalid', '1.0.0'), null)

  const cfg = { minSupportedVersion: '1.2.0', latestVersion: '1.5.0', maintenance: false }
  assert.equal(evaluateAppVersion(cfg, '1.1.9'), 'force')
  assert.equal(evaluateAppVersion(cfg, undefined, { requireVersion: true }), 'force')
  assert.equal(evaluateAppVersion({ minSupportedVersion: '0.1.0', latestVersion: '1.0.0', maintenance: false }, undefined, { requireVersion: true }), 'ok')
  assert.equal(evaluateAppVersion(cfg, '1.2.0'), 'soft')
  assert.equal(evaluateAppVersion(cfg, '1.4.9'), 'soft')
  assert.equal(evaluateAppVersion(cfg, '1.5.0'), 'ok')
  assert.equal(evaluateAppVersion(cfg, '2.0.0'), 'ok')
  assert.equal(evaluateAppVersion({ ...cfg, maintenance: true }, '2.0.0'), 'maintenance')
})

test('admin manages app config, public endpoint reports status, and 426/503 gate enforces it', async () => {
  // فقط admin اجازهٔ ویرایش تنظیمات نسخهٔ اپ را دارد.
  const forbidden = await app.inject({
    method: 'PATCH',
    url: '/api/admin/app-config/ios',
    headers: { origin: ORIGIN, 'x-csrf-token': modCsrf },
    cookies: { tillsamans_sid: modCookie, tillsamans_csrf: modCsrf },
    payload: { latestVersion: '2.0.0' },
  })
  assert.equal(forbidden.statusCode, 403)

  // بدون step-up، حتی admin هم 403 step_up_required می‌گیرد.
  const needsStepUp = await app.inject({
    method: 'PATCH',
    url: '/api/admin/app-config/ios',
    headers: { origin: ORIGIN, 'x-csrf-token': adminCsrf },
    cookies: { tillsamans_sid: adminCookie, tillsamans_csrf: adminCsrf },
    payload: { latestVersion: '2.0.0' },
  })
  assert.equal(needsStepUp.statusCode, 403)
  assert.equal(needsStepUp.json().code, 'step_up_required')

  const setup2fa = await app.inject({
    method: 'POST',
    url: '/api/auth/2fa/setup',
    headers: { origin: ORIGIN, 'x-csrf-token': adminCsrf },
    cookies: { tillsamans_sid: adminCookie, tillsamans_csrf: adminCsrf },
  })
  assert.equal(setup2fa.statusCode, 200, setup2fa.body)
  const twoFaSecret = setup2fa.json().secret
  const nowMs = Date.now()
  const enable2fa = await app.inject({
    method: 'POST',
    url: '/api/auth/2fa/enable',
    headers: { origin: ORIGIN, 'x-csrf-token': adminCsrf },
    cookies: { tillsamans_sid: adminCookie, tillsamans_csrf: adminCsrf },
    payload: { code: totpFor(twoFaSecret).generate({ timestamp: nowMs - 30_000 }) },
  })
  assert.equal(enable2fa.statusCode, 200, enable2fa.body)
  adminCookie = enable2fa.cookies.find((c) => c.name === 'tillsamans_sid')?.value ?? adminCookie
  adminCsrf = enable2fa.cookies.find((c) => c.name === 'tillsamans_csrf')?.value ?? adminCsrf

  const stepUpRes = await app.inject({
    method: 'POST',
    url: '/api/auth/step-up',
    headers: { origin: ORIGIN, 'x-csrf-token': adminCsrf },
    cookies: { tillsamans_sid: adminCookie, tillsamans_csrf: adminCsrf },
    payload: { password: PASSWORD, code: totpFor(twoFaSecret).generate({ timestamp: nowMs }) },
  })
  assert.equal(stepUpRes.statusCode, 200, stepUpRes.body)

  // حداقل نسخه بالاتر از آخرین نسخه رد می‌شود.
  const badRange = await app.inject({
    method: 'PATCH',
    url: '/api/admin/app-config/ios',
    headers: { origin: ORIGIN, 'x-csrf-token': adminCsrf },
    cookies: { tillsamans_sid: adminCookie, tillsamans_csrf: adminCsrf },
    payload: { minSupportedVersion: '2.0.0', latestVersion: '1.5.0' },
  })
  assert.equal(badRange.statusCode, 422)

  // آدرس فروشگاه غیر HTTPS رد می‌شود.
  const badUrl = await app.inject({
    method: 'PATCH',
    url: '/api/admin/app-config/ios',
    headers: { origin: ORIGIN, 'x-csrf-token': adminCsrf },
    cookies: { tillsamans_sid: adminCookie, tillsamans_csrf: adminCsrf },
    payload: { storeUrl: 'http://apps.apple.com/app/id123' },
  })
  assert.equal(badUrl.statusCode, 422)

  const updated = await app.inject({
    method: 'PATCH',
    url: '/api/admin/app-config/ios',
    headers: { origin: ORIGIN, 'x-csrf-token': adminCsrf },
    cookies: { tillsamans_sid: adminCookie, tillsamans_csrf: adminCsrf },
    payload: {
      minSupportedVersion: '1.2.0',
      latestVersion: '1.5.0',
      storeUrl: 'https://apps.apple.com/app/hamvatan/id123456789',
      updateMessage: 'نسخهٔ جدید آماده است',
      maintenance: false,
    },
  })
  assert.equal(updated.statusCode, 200, updated.body)
  assert.equal(updated.json().minSupportedVersion, '1.2.0')

  const list = await app.inject({
    method: 'GET',
    url: '/api/admin/app-config',
    headers: { origin: ORIGIN },
    cookies: { tillsamans_sid: adminCookie },
  })
  assert.equal(list.statusCode, 200)
  assert.equal(list.json().items.length, 2)

  // مسیر عمومی بدون کش وضعیت soft/force/ok را درست برمی‌گرداند.
  const forceRes = await app.inject({ method: 'GET', url: '/api/app-config?platform=ios&version=1.0.0' })
  assert.equal(forceRes.statusCode, 200)
  assert.equal(forceRes.headers['cache-control'], 'no-store')
  assert.equal(forceRes.json().updateStatus, 'force')

  const softRes = await app.inject({ method: 'GET', url: '/api/app-config?platform=ios&version=1.3.0' })
  assert.equal(softRes.statusCode, 200)
  assert.equal(softRes.json().updateStatus, 'soft')

  const okRes = await app.inject({ method: 'GET', url: '/api/app-config?platform=ios&version=1.5.0' })
  assert.equal(okRes.statusCode, 200)
  assert.equal(okRes.json().updateStatus, 'ok')

  // گیت 426 روی هدر X-App-Platform / X-App-Version
  const blocked = await app.inject({
    method: 'GET',
    url: '/api/news?limit=1',
    headers: { 'x-app-platform': 'ios', 'x-app-version': '1.0.0' },
  })
  assert.equal(blocked.statusCode, 426)
  assert.equal(blocked.json().code, 'upgrade_required')

  // نسخهٔ جدیدتر و وب بدون هدر عبور می‌کنند.
  const allowed = await app.inject({
    method: 'GET',
    url: '/api/news?limit=1',
    headers: { 'x-app-platform': 'ios', 'x-app-version': '1.2.0' },
  })
  assert.equal(allowed.statusCode, 200)

  const web = await app.inject({ method: 'GET', url: '/api/news?limit=1' })
  assert.equal(web.statusCode, 200)

  // حالت maintenance روی درخواست‌های اپ 503 برمی‌گرداند ولی /api/app-config باز می‌ماند.
  const maint = await app.inject({
    method: 'PATCH',
    url: '/api/admin/app-config/ios',
    headers: { origin: ORIGIN, 'x-csrf-token': adminCsrf },
    cookies: { tillsamans_sid: adminCookie, tillsamans_csrf: adminCsrf },
    payload: { maintenance: true, maintenanceMessage: 'در حال ارتقا هستیم' },
  })
  assert.equal(maint.statusCode, 200)

  const maintBlocked = await app.inject({
    method: 'GET',
    url: '/api/news?limit=1',
    headers: { 'x-app-platform': 'ios', 'x-app-version': '2.0.0' },
  })
  assert.equal(maintBlocked.statusCode, 503)
  assert.equal(maintBlocked.json().code, 'maintenance')

  const cfgDuringMaint = await app.inject({ method: 'GET', url: '/api/app-config?platform=ios&version=2.0.0' })
  assert.equal(cfgDuringMaint.statusCode, 200)
  assert.equal(cfgDuringMaint.json().updateStatus, 'maintenance')

  // CORS اجازهٔ هدرهای نسخهٔ اپ را می‌دهد.
  const preflight = await app.inject({
    method: 'OPTIONS',
    url: '/api/news',
    headers: {
      origin: ORIGIN,
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'x-app-platform,x-app-version',
    },
  })
  assert.ok([200, 204].includes(preflight.statusCode))
  assert.match(String(preflight.headers['access-control-allow-headers'] ?? '').toLowerCase(), /x-app-platform/)
})
