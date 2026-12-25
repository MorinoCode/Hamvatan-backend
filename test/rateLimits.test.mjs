import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closePool, query } from '../src/db/pool.js'

// سقف نرخ مسیرهایی که هزینه‌ی محسوس دارند (ساخت secret/QR/کد بازیابی، نوشتن فایل
// روی دیسک و aggregate گزارش) باید مستقل از سقف سراسری و دقیقاً به اندازه‌ی
// config باشد: N درخواست اول رد نمی‌شوند، درخواست N+1 با ۴۲۹ تمیز می‌خورد.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const memberEmail = `limits-${runId}@example.test`
// کلید سقف برای کاربر وارد‌شده شناسه‌ی اوست (نه IP)، پس هر تست مسیر-محور یک
// مدیر جدا می‌گیرد تا سهمیه‌ی تست قبلی روی تست بعدی اثر نگذارد.
const uploadAdminEmail = `limits-upload-${runId}@example.test`
const exportAdminEmail = `limits-export-${runId}@example.test`
const reportAdminEmail = `limits-report-${runId}@example.test`
const adminEmails = [uploadAdminEmail, exportAdminEmail, reportAdminEmail]
const password = 'RateLimitPass123!'

let app
let memberCookie
let uploadAdminCookie
let uploadAdminCsrf
let exportAdminCookie
let reportAdminCookie

async function signup(email, ip) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: ip,
    payload: { displayName: 'آزمون سقف نرخ', email, password },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.cookies.find((item) => item.name === 'tillsamans_sid')?.value
}

function call({ method = 'POST', url, cookie, csrf, ip }) {
  return app.inject({
    method,
    url,
    headers: { origin: ORIGIN, ...(csrf ? { 'x-csrf-token': csrf } : {}) },
    remoteAddress: ip,
    ...(cookie
      ? { cookies: { tillsamans_sid: cookie, ...(csrf ? { tillsamans_csrf: csrf } : {}) } }
      : {}),
  })
}

/** سقف مسیر را دقیقاً می‌سنجد: `limit` درخواست مجاز، درخواست بعدی ۴۲۹ بدون stack. */
async function expectCeiling({ url, method, cookie, csrf, ip, limit, allowed }) {
  for (let attempt = 1; attempt <= limit; attempt += 1) {
    const response = await call({ method, url, cookie, csrf, ip })
    assert.notEqual(response.statusCode, 429, `درخواست ${attempt}/${limit} نبايد محدود شود`)
    assert.ok(allowed.includes(response.statusCode), `درخواست ${attempt}: ${response.statusCode} ${response.body}`)
  }

  const limited = await call({ method, url, cookie, csrf, ip })
  assert.equal(limited.statusCode, 429, `درخواست ${limit + 1} بايد ۴۲۹ بگيرد`)
  const body = limited.json()
  assert.equal(body.code, 'rate_limited')
  assert.equal(JSON.stringify(body).includes('at '), false, 'پاسخ ۴۲۹ نبايد stack داشته باشد')
  return limited
}

before(async () => {
  app = await buildApp({ logger: false })
  memberCookie = await signup(memberEmail, '198.51.100.11')
  uploadAdminCookie = await signup(uploadAdminEmail, '198.51.100.12')
  exportAdminCookie = await signup(exportAdminEmail, '198.51.100.13')
  reportAdminCookie = await signup(reportAdminEmail, '198.51.100.14')
  await query("UPDATE users SET role = 'admin' WHERE email = ANY($1::text[])", [adminEmails])
  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { origin: ORIGIN },
    cookies: { tillsamans_sid: uploadAdminCookie },
  })
  uploadAdminCsrf = me.cookies.find((item) => item.name === 'tillsamans_csrf')?.value
})

after(async () => {
  await query('DELETE FROM users WHERE email = ANY($1::text[])', [[memberEmail, ...adminEmails]])
  await app.close()
  await closePool()
})

test('the global ceiling is per-user for members and a shared-gateway ceiling for IPs', async () => {
  // ترافیک ناشناس یک IP مشترک CGNAT است؛ سقفش باید از سقف کاربر بالاتر باشد،
  // وگرنه صدها کاربر یک سیم‌کارت سهمیه‌ی هم را می‌سوزانند.
  const ip = '198.51.100.31'
  const url = `/api/news?limit=1&n=${runId}`
  const anonymous = await call({ method: 'GET', url, ip })
  assert.equal(anonymous.statusCode, 200, anonymous.body)
  assert.equal(
    anonymous.headers['x-ratelimit-limit'],
    String(config.auth.globalRateLimit.anonymousMax),
  )
  assert.ok(
    config.auth.globalRateLimit.anonymousMax > config.auth.globalRateLimit.max,
    'سقف IP ناشناس باید بالاتر از سقف کاربر باشد',
  )

  // کاربر وارد‌شده حتی پشت همان IP کلید و سقف خودش را دارد.
  const member = await call({ method: 'GET', url: `/api/news?limit=1&m=${runId}`, ip, cookie: memberCookie })
  assert.equal(member.statusCode, 200, member.body)
  assert.equal(member.headers['x-ratelimit-limit'], String(config.auth.globalRateLimit.max))
})

test('2FA setup stops exactly at its own ceiling and leaves other routes alone', async () => {
  // هر تست IP خودش را دارد؛ سهمیه‌ی تست‌های دیگر روی این مسیر حساب نمی‌شود.
  const ip = '198.51.100.21'
  await expectCeiling({
    url: '/api/auth/2fa/setup',
    cookie: memberCookie,
    ip,
    limit: config.auth.twoFactorRateLimit.max,
    allowed: [200],
  })

  // سقف 2FA نباید ورود/ثبت‌نام همان IP را قربانی کند: هر مسیر سهمیه‌ی جداست.
  const login = await call({ url: '/api/auth/login', ip })
  assert.notEqual(login.statusCode, 429, 'سقف 2FA نبايد روی مسیر login اثر بگذارد')
  assert.equal(login.statusCode, 422, login.body)
})

test('admin image upload is capped by the configured panel limit', async () => {
  const ip = '198.51.100.22'
  const limit = config.rateLimits.panelUpload.max

  await expectCeiling({
    url: '/api/admin/ad-images',
    cookie: uploadAdminCookie,
    csrf: uploadAdminCsrf,
    ip,
    limit,
    // بدون بدنه multipart، همان سقف شمرده می‌شود ولی پاسخ ۴۱۵ است.
    allowed: [415],
  })

  // سقف آپلود مستقل است: آپلود درخواست تبلیغ از همان IP هنوز مجاز است.
  const publicUpload = await call({ url: '/api/media/ad-requests/images', ip })
  assert.notEqual(publicUpload.statusCode, 429, 'سقف آپلود پنل نبايد روی آپلود عمومی اثر بگذارد')
})

test('the ad report CSV export has a tighter, independent ceiling', async () => {
  const ip = '198.51.100.23'
  const limit = config.rateLimits.adReportExport.max

  // خروجی CSV تأیید مجدد هویت می‌خواهد؛ این تست فقط سقف نرخ را می‌سنجد، پس
  // پنجره‌ی تأیید همان نشست را مستقیم باز می‌کنیم.
  await query(
    `UPDATE user_sessions SET step_up_until = now() + interval '10 minutes'
      WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
    [exportAdminEmail],
  )

  await expectCeiling({
    url: '/api/admin/reports/ads/export.csv',
    method: 'GET',
    cookie: exportAdminCookie,
    ip,
    limit,
    allowed: [200],
  })

  // صفحه‌ی گزارش از همان IP سهمیه‌ی خودش را دارد و نباید ۴۲۹ بگیرد.
  const report = await call({ url: '/api/admin/reports/ads', method: 'GET', cookie: uploadAdminCookie, ip })
  assert.equal(report.statusCode, 200, report.body)
})

test('the ad report page is capped by its configured ceiling', async () => {
  const ip = '198.51.100.24'
  await expectCeiling({
    url: '/api/admin/reports/ads',
    method: 'GET',
    cookie: reportAdminCookie,
    ip,
    limit: config.rateLimits.adReport.max,
    allowed: [200],
  })
})
