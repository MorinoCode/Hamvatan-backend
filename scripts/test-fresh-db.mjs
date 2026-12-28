// آزمون یکپارچه روی دیتابیس کاملاً خالی و موقت.
//
//   cd backend && npm run test:fresh
//
// مراحل:
//   ۱) یک دیتابیس موقت با نام یکتا می‌سازد (از همان اعتبارنامه DATABASE_URL).
//   ۲) `scripts/db-setup.js` را دو بار روی آن اجرا می‌کند تا idempotent بودن اثبات شود.
//   ۳) همان اپ واقعی Fastify را با `app.inject()` بالا می‌آورد (بدون پورت/سرور جانبی)
//      و سناریوهای زیر را روی دیتابیس تازه بررسی می‌کند:
//        - گارد دسترسی پنل (۴۰۱ بدون نشست، ۴۰۳ برای member) و CSRF با Origin بیگانه
//        - نبود قید قدیمی `ad_request_approved_has_creative` و پر بودن allowed_types
//        - رد شدن قالب/جایگاه ناسازگار در ثبت عمومی، تأیید صف و ساخت/ویرایش ادمین
//        - تعارض‌های صف: تأیید/رد تکراری، تأیید پس از رد، و شناسه ناموجود
//        - تأیید درخواست سازگار، انتشار فوری، و حذف آگهی تأییدشده از مسیر تب تبلیغات
//   ۴) در هر مسیر خطا (خطای setup، خطای assertion، SIGINT/SIGTERM) دیتابیس موقت را
//      DROP می‌کند؛ حذف با یک اتصال تازه انجام می‌شود تا به اتصال آزمون وابسته نباشد.
//
// متغیر DATABASE_URL فقط برای ساخت/حذف دیتابیس موقت استفاده می‌شود؛ مسیر اپ در همان
// پروسه به دیتابیس موقت تغییر می‌کند و دیتابیس اصلی هرگز نوشته/حذف نمی‌شود.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { Secret, TOTP } from 'otpauth'

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ORIGIN = 'http://localhost:5174'
const ADMIN_EMAIL = 'fresh-admin@tillsamans.local'
const ADMIN_PASSWORD = 'FreshTest123'
const MEMBER_EMAIL = 'fresh-member@tillsamans.local'
const MEMBER_PASSWORD = 'FreshMember123'
const TEST_EMAIL = 'fresh-test@example.com'

const baseDatabaseUrl = process.env.DATABASE_URL
if (!baseDatabaseUrl) {
  console.error('✗ DATABASE_URL تنظیم نشده است؛ اسکریپت به همان اعتبارنامه دیتابیس نیاز دارد.')
  process.exit(1)
}

const databaseName = `tillsamans_verify_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
if (!/^[a-z][a-z0-9_]{0,62}$/.test(databaseName)) {
  console.error(`✗ نام دیتابیس موقت معتبر نیست: ${databaseName}`)
  process.exit(1)
}

function databaseUrl(name) {
  const url = new URL(baseDatabaseUrl)
  url.pathname = `/${name}`
  return url.toString()
}

const tempDatabaseUrl = databaseUrl(databaseName)

// هیچ داده‌ای از دیتابیس اصلی نباید خوانده شود؛ کانفیگ اپ پیش از import به موقت اشاره می‌کند.
process.env.DATABASE_URL = tempDatabaseUrl
process.env.APP_ORIGIN = 'http://localhost:5173'
process.env.ADMIN_ORIGIN = ORIGIN
process.env.ALLOWED_ORIGINS = ORIGIN
process.env.NODE_ENV = 'test'

let checks = 0
function pass(label) {
  checks += 1
  console.log(`✓ ${label}`)
}

function check(condition, label, detail = '') {
  if (!condition) throw new Error(`${label}${detail ? ` — ${detail}` : ''}`)
  pass(label)
}

function expectStatus(result, expected, label) {
  check(
    result.status === expected,
    label,
    `انتظار ${expected}، دریافت ${result.status}: ${JSON.stringify(result.body)}`,
  )
}

function runSetup() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(backendRoot, 'scripts', 'db-setup.js')], {
      cwd: backendRoot,
      env: { ...process.env, DATABASE_URL: tempDatabaseUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let output = ''
    child.stdout.on('data', (chunk) => {
      output += chunk
    })
    child.stderr.on('data', (chunk) => {
      output += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`db:setup با کد ${code} تمام شد:\n${output}`))
    })
  })
}

let app = null
let poolModule = null
let databaseMayExist = false
let cleanupPromise = null
let interrupted = false

function sessionCookie(response) {
  const raw = response.headers['set-cookie']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (!value) throw new Error('پاسخ ورود کوکی نشست ندارد')
  return value.split(';')[0]
}

// اتصال کوتاه‌عمر برای ساخت/حذف دیتابیس؛ اتصال آزمون به آن وابسته نیست.
async function withAdmin(fn) {
  const client = new pg.Client({ connectionString: databaseUrl('postgres') })
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end().catch(() => {})
  }
}

async function run() {
  console.log(`▶ دیتابیس موقت: ${databaseName}`)

  // پرچم پیش از CREATE تا اگر وسط ساخت SIGINT برسد هم cleanup تلاش کند.
  databaseMayExist = true
  await withAdmin((client) => client.query(`CREATE DATABASE ${databaseName} TEMPLATE template0`))
  pass('دیتابیس خالی ساخته شد')

  await runSetup()
  pass('db:setup اجرای اول روی دیتابیس خالی')
  await runSetup()
  pass('db:setup اجرای دوم بدون خطا (تکرارپذیر)')

  // import پویا: config/pool فقط بعد از تنظیم DATABASE_URL موقت خوانده می‌شوند.
  // pool اول import می‌شود تا اگر import اپ شکست بخورد، cleanup بتواند آن را ببندد.
  poolModule = await import('../src/db/pool.js')
  const poolApi = poolModule
  const { buildApp } = await import('../src/app.js')
  app = await buildApp({ logger: false })
  await app.ready()

  async function api(method, url, { body, cookie, origin = ORIGIN } = {}) {
    const response = await app.inject({
      method,
      url: `/api${url}`,
      headers: {
        origin,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(cookie ? { cookie } : {}),
      },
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

  // --- وضعیت schema تازه ---------------------------------------------------
  const oldConstraint = await poolApi.query(
    "SELECT 1 FROM pg_constraint WHERE conname = 'ad_request_approved_has_creative'",
  )
  check(oldConstraint.rowCount === 0, 'قید قدیمی approved ⇒ creative_id روی دیتابیس تازه وجود ندارد')

  // ایندکس‌های صفحه‌بندی باید در مسیر نصب تازه (db:setup → migrations) ساخته شوند.
  const paginationIndexes = await poolApi.query(
    `SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = ANY($1::text[])`,
    [
      [
        'idx_news_published_id',
        'idx_jobs_published_id',
        'idx_classifieds_published_id',
        'idx_companies_verified_updated_id',
      ],
    ],
  )
  check(
    paginationIndexes.rowCount === 4,
    'ایندکس‌های صفحه‌بندی روی دیتابیس تازه ساخته شدند',
    `دریافت ${paginationIndexes.rowCount} از ۴`,
  )

  const placements = await poolApi.query(
    'SELECT code, cardinality(allowed_types) AS types FROM ad_placements ORDER BY id',
  )
  check(placements.rowCount > 0, 'جایگاه‌ها seed شدند', `دریافت ${placements.rowCount}`)
  check(
    placements.rows.every((row) => row.types > 0),
    'allowed_types برای همه جایگاه‌ها توسط seed پر شد',
  )

  // --- کاربر ادمین ---------------------------------------------------------
  const signup = await api('POST', '/auth/signup', {
    body: { displayName: 'Fresh Test', email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  })
  expectStatus(signup, 201, 'ثبت‌نام کاربر آزمون')
  await poolApi.query("UPDATE users SET role = 'admin' WHERE email = $1", [ADMIN_EMAIL])

  const login = await api('POST', '/auth/login', {
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  })
  expectStatus(login, 200, 'ورود ادمین روی دیتابیس تازه')
  const adminCookie = sessionCookie(login)

  // --- ۰) گارد دسترسی پنل و CSRF -------------------------------------------
  const anonymousStats = await api('GET', '/admin/stats')
  expectStatus(anonymousStats, 401, 'پنل بدون نشست ۴۰۱ می‌دهد')
  check(anonymousStats.body?.code === 'unauthorized', 'کد خطای بدون نشست unauthorized است')

  const memberSignup = await api('POST', '/auth/signup', {
    body: { displayName: 'Fresh Member', email: MEMBER_EMAIL, password: MEMBER_PASSWORD },
  })
  expectStatus(memberSignup, 201, 'ثبت‌نام کاربر member')
  const memberCookie = sessionCookie(memberSignup)

  const memberStats = await api('GET', '/admin/stats', { cookie: memberCookie })
  expectStatus(memberStats, 403, 'کاربر member به پنل ۴۰۳ می‌گیرد')
  check(memberStats.body?.code === 'forbidden', 'کد خطای member برابر forbidden است')

  const anonymousApprove = await api('POST', '/admin/ad-requests/999999999/approve', { body: {} })
  expectStatus(anonymousApprove, 401, 'تأیید صف بدون نشست ۴۰۱ می‌دهد')

  const memberApprove = await api('POST', '/admin/ad-requests/999999999/approve', {
    body: {},
    cookie: memberCookie,
  })
  expectStatus(memberApprove, 403, 'تأیید صف با حساب member ۴۰۳ می‌دهد')

  const anonymousDelete = await api('DELETE', '/admin/ads/999999999')
  expectStatus(anonymousDelete, 401, 'حذف آگهی بدون نشست ۴۰۱ می‌دهد')

  const memberDelete = await api('DELETE', '/admin/ads/999999999', { cookie: memberCookie })
  expectStatus(memberDelete, 403, 'حذف آگهی با حساب member ۴۰۳ می‌دهد')

  // --- ۱) ثبت عمومی ناسازگار ----------------------------------------------
  const badPublic = await api('POST', '/ad-requests', {
    body: {
      advertiserName: 'TEST-FRESH برند',
      contactName: 'آزمون تازه',
      contactEmail: TEST_EMAIL,
      placementCode: 'home-hero',
      type: 'text-link',
      title: 'TEST-FRESH لینک در بیلبورد',
      targetUrl: 'https://example.com/fresh-bad-public',
    },
  })
  expectStatus(badPublic, 422, 'ثبت عمومی قالب ناسازگار رد شد')
  check(
    Boolean(badPublic.body?.fields?.type),
    'خطای قالب ناسازگار روی فیلد type برگشت',
    JSON.stringify(badPublic.body),
  )
  const badRows = await poolApi.query(
    'SELECT 1 FROM ad_requests WHERE contact_email = $1 AND target_url = $2',
    [TEST_EMAIL, 'https://example.com/fresh-bad-public'],
  )
  check(badRows.rowCount === 0, 'درخواست ناسازگار هیچ ردیفی در صف بازبینی نساخت')

  // --- ۲) درخواست سازگار و تأیید -----------------------------------------
  const target = 'https://example.com/fresh-verify'
  const submit = await api('POST', '/ad-requests', {
    body: {
      advertiserName: 'TEST-FRESH برند تازه',
      contactName: 'آزمون تازه',
      contactEmail: TEST_EMAIL,
      placementCode: 'news-infeed',
      type: 'sponsored-card',
      title: 'TEST-FRESH کارت دیتابیس تازه',
      targetUrl: target,
    },
  })
  expectStatus(submit, 201, 'ثبت درخواست سازگار')
  check(submit.body?.status === 'pending', 'درخواست جدید pending است')
  check(Boolean(submit.body?.statusToken), 'ثبت درخواست توکن پیگیری برمی‌گرداند')
  const publicStatus = await api('GET', `/ad-requests/status/${submit.body.statusToken}`)
  expectStatus(publicStatus, 200, 'وضعیت عمومی با توکن پیگیری در دسترس است')
  check(publicStatus.body?.status === 'pending', 'وضعیت عمومی فعلاً pending است')

  const pendingAds = await api('GET', '/ads?placement=news-infeed')
  check(
    Array.isArray(pendingAds.body) && !pendingAds.body.some((ad) => ad.targetUrl === target),
    'درخواست pending در سایت سرو نمی‌شود',
  )

  // CSRF: مبدأ بیگانه باید پیش از هر تغییری رد شود.
  const foreignApprove = await api('POST', `/admin/ad-requests/${submit.body.id}/approve`, {
    body: {},
    cookie: adminCookie,
    origin: 'https://evil.example',
  })
  expectStatus(foreignApprove, 403, 'تأیید با Origin بیگانه ۴۰۳ می‌شود')
  check(foreignApprove.body?.code === 'origin_not_allowed', 'کد خطای CSRF درست است')

  const stillPending = await poolApi.query(
    'SELECT status FROM ad_requests WHERE id = $1',
    [submit.body.id],
  )
  check(stillPending.rows[0]?.status === 'pending', 'CSRF تأیید را منتشر نکرد')

  const placementBefore = await poolApi.query(
    "SELECT max_items FROM ad_placements WHERE code = 'home-hero'",
  )
  const nextMaxItems = placementBefore.rows[0]?.max_items === 1 ? 2 : 1
  const foreignPlacement = await api('PATCH', '/admin/placements/home-hero', {
    body: { maxItems: nextMaxItems },
    cookie: adminCookie,
    origin: 'https://evil.example',
  })
  expectStatus(foreignPlacement, 403, 'ویرایش جایگاه با Origin بیگانه ۴۰۳ می‌شود')

  const placementAfter = await poolApi.query(
    "SELECT max_items FROM ad_placements WHERE code = 'home-hero'",
  )
  check(
    placementAfter.rows[0]?.max_items === placementBefore.rows[0]?.max_items,
    'CSRF جایگاه را تغییر نداد',
  )

  const approve = await api('POST', `/admin/ad-requests/${submit.body.id}/approve`, {
    body: {},
    cookie: adminCookie,
  })
  expectStatus(approve, 200, 'تأیید درخواست از مسیر ادمین')
  const creativeId = approve.body?.creativeId
  check(Boolean(creativeId), 'تأیید یک کریتیو واقعی ساخت', JSON.stringify(approve.body))

  const liveAds = await api('GET', '/ads?placement=news-infeed')
  check(
    Array.isArray(liveAds.body) && liveAds.body.some((ad) => ad.targetUrl === target),
    'آگهی تأییدشده در /api/ads منتشر شد',
  )

  // --- ۲.۱) تعارض‌های صف بازبینی ------------------------------------------
  const creativeCount = await poolApi.query('SELECT count(*)::int AS n FROM ad_creatives')

  const reApprove = await api('POST', `/admin/ad-requests/${submit.body.id}/approve`, {
    body: {},
    cookie: adminCookie,
  })
  expectStatus(reApprove, 409, 'تأیید دوباره همان درخواست ۴۰۹ می‌دهد')
  check(reApprove.body?.code === 'already_reviewed', 'کد تأیید تکراری already_reviewed است')

  const rejectApproved = await api('POST', `/admin/ad-requests/${submit.body.id}/reject`, {
    body: { note: 'تلاش برای رد پس از تأیید' },
    cookie: adminCookie,
  })
  expectStatus(rejectApproved, 409, 'رد درخواست تأییدشده ۴۰۹ می‌دهد')
  check(
    rejectApproved.body?.code === 'already_reviewed',
    'کد رد پس از تأیید already_reviewed است',
  )

  const creativeCountAfter = await poolApi.query('SELECT count(*)::int AS n FROM ad_creatives')
  check(
    creativeCountAfter.rows[0].n === creativeCount.rows[0].n,
    'تأیید تکراری کریتیو جدید نساخت',
  )

  const approvedState = await poolApi.query(
    'SELECT status, creative_id FROM ad_requests WHERE id = $1',
    [submit.body.id],
  )
  check(
    approvedState.rows[0]?.status === 'approved' && approvedState.rows[0]?.creative_id !== null,
    'وضعیت درخواست پس از تعارض‌ها approved ماند',
  )

  const missingApprove = await api('POST', '/admin/ad-requests/999999999/approve', {
    body: {},
    cookie: adminCookie,
  })
  expectStatus(missingApprove, 404, 'تأیید شناسه ناموجود ۴۰۴ می‌دهد')
  check(missingApprove.body?.code === 'not_found', 'کد ۴۰۴ تأیید not_found است')

  const missingReject = await api('POST', '/admin/ad-requests/999999999/reject', {
    body: { note: 'ناموجود' },
    cookie: adminCookie,
  })
  expectStatus(missingReject, 404, 'رد شناسه ناموجود ۴۰۴ می‌دهد')
  check(missingReject.body?.code === 'not_found', 'کد ۴۰۴ رد not_found است')

  // --- ۳) ساخت و ویرایش ناسازگار از API ادمین -----------------------------
  // همان کمپین ساخته‌شده در تأیید کافی است؛ ساخت دوباره آگهی‌دهنده/کمپین
  // فقط یک وابستگی اضافه به این آزمون تحمیل می‌کند.
  const campaignRow = await poolApi.query(
    'SELECT campaign_id FROM ad_creatives WHERE id = $1',
    [creativeId],
  )
  const campaignId = campaignRow.rows[0]?.campaign_id
  check(Boolean(campaignId), 'کمپین آگهی تأییدشده پیدا شد')

  const badCreate = await api('POST', '/admin/ads', {
    body: {
      campaignId,
      type: 'sponsored-card',
      title: 'TEST-FRESH کارت در بنر',
      description: '',
      sponsor: '',
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: 'https://example.com/fresh-bad-create',
      ctaLabel: '',
      priority: 0,
      isActive: true,
      placementCodes: ['news-top'],
    },
    cookie: adminCookie,
  })
  expectStatus(badCreate, 422, 'ساخت آگهی ناسازگار از API ادمین رد شد')
  check(
    Boolean(badCreate.body?.fields?.placementCodes),
    'خطای ساخت ناسازگار روی فیلد placementCodes برگشت',
    JSON.stringify(badCreate.body),
  )

  const badPatch = await api('PATCH', `/admin/ads/${creativeId}`, {
    body: {
      type: 'text-link',
      version: (await poolApi.query('SELECT version FROM ad_creatives WHERE id = $1', [creativeId])).rows[0]
        .version,
    },
    cookie: adminCookie,
  })
  expectStatus(badPatch, 422, 'ویرایش قالب به ناسازگار رد شد')
  check(
    Boolean(badPatch.body?.fields?.placementCodes),
    'خطای ویرایش ناسازگار روی فیلد placementCodes برگشت',
  )

  const normalPatch = await api('PATCH', `/admin/ads/${creativeId}`, {
    body: {
      title: 'TEST-FRESH کارت دیتابیس تازه — ویرایش',
      version: (await poolApi.query('SELECT version FROM ad_creatives WHERE id = $1', [creativeId])).rows[0]
        .version,
    },
    cookie: adminCookie,
  })
  expectStatus(normalPatch, 200, 'ویرایش عادی آگهی سازگار کار می‌کند')

  // --- ۴) تأیید ردیف pending ناسازگار (شبیه داده قدیمی) -------------------
  const legacy = await poolApi.query(
    `INSERT INTO ad_requests
       (advertiser_name, contact_name, contact_email, placement_code, type, title, target_url, status)
     VALUES ('TEST-FRESH قدیمی', 'آزمون قدیمی', $1, 'home-hero', 'text_link',
             'TEST-FRESH لینک قدیمی', 'https://example.com/fresh-legacy', 'pending')
     RETURNING id`,
    [TEST_EMAIL],
  )
  const legacyId = legacy.rows[0].id

  const badApprove = await api('POST', `/admin/ad-requests/${legacyId}/approve`, {
    body: {},
    cookie: adminCookie,
  })
  expectStatus(badApprove, 409, 'تأیید درخواست ناسازگار رد شد')
  check(
    badApprove.body?.code === 'placement_incompatible',
    'کد خطای تأیید ناسازگار درست است',
    JSON.stringify(badApprove.body),
  )

  const legacyState = await poolApi.query(
    'SELECT status, creative_id FROM ad_requests WHERE id = $1',
    [legacyId],
  )
  check(
    legacyState.rows[0]?.status === 'pending' && legacyState.rows[0]?.creative_id === null,
    'درخواست ناسازگار پس از رد تأیید همچنان pending ماند',
    JSON.stringify(legacyState.rows[0]),
  )

  // --- ۴.۱) رد درخواست و تعارض‌های پس از آن -------------------------------
  const rejectLegacy = await api('POST', `/admin/ad-requests/${legacyId}/reject`, {
    body: { note: 'قالب با جایگاه سازگار نیست' },
    cookie: adminCookie,
  })
  expectStatus(rejectLegacy, 200, 'رد درخواست pending')
  check(rejectLegacy.body?.status === 'rejected', 'وضعیت پس از رد rejected است')

  const legacyRejected = await poolApi.query(
    'SELECT status, creative_id, review_note FROM ad_requests WHERE id = $1',
    [legacyId],
  )
  check(
    legacyRejected.rows[0]?.status === 'rejected' && legacyRejected.rows[0]?.creative_id === null,
    'رد درخواست هیچ آگهی‌ای نساخت',
  )
  check(Boolean(legacyRejected.rows[0]?.review_note), 'یادداشت رد ذخیره شد')

  const rejectLegacyAgain = await api('POST', `/admin/ad-requests/${legacyId}/reject`, {
    body: {},
    cookie: adminCookie,
  })
  expectStatus(rejectLegacyAgain, 409, 'رد دوباره ۴۰۹ می‌دهد')
  check(rejectLegacyAgain.body?.code === 'already_reviewed', 'کد رد دوباره already_reviewed است')

  const approveRejected = await api('POST', `/admin/ad-requests/${legacyId}/approve`, {
    body: {},
    cookie: adminCookie,
  })
  expectStatus(approveRejected, 409, 'تأیید درخواست ردشده ۴۰۹ می‌دهد')
  check(approveRejected.body?.code === 'already_reviewed', 'کد تأیید ردشده already_reviewed است')

  // --- ۵) آرشیو نرم و بازیابی آگهی تأییدشده -------------------------------
  const removed = await api('DELETE', `/admin/ads/${creativeId}`, { cookie: adminCookie })
  expectStatus(removed, 200, 'آرشیو آگهی تأییدشده از API تبلیغات')

  const removedCreative = await poolApi.query(
    'SELECT deleted_at, is_active FROM ad_creatives WHERE id = $1',
    [creativeId],
  )
  check(
    removedCreative.rows[0]?.deleted_at !== null && removedCreative.rows[0]?.is_active === false,
    'کریتیو به‌صورت نرم آرشیو شد و خاموش ماند',
  )

  const archivedList = await api('GET', '/admin/ads?state=archived', { cookie: adminCookie })
  check(
    archivedList.body?.items?.some((ad) => ad.id === String(creativeId)),
    'آگهی آرشیوشده در فیلتر archived دیده می‌شود',
  )

  const requestState = await poolApi.query(
    'SELECT status, creative_id FROM ad_requests WHERE id = $1',
    [submit.body.id],
  )
  check(
    requestState.rows[0]?.status === 'approved' &&
      String(requestState.rows[0]?.creative_id) === String(creativeId),
    'ردیف درخواست سابقه تأیید و ارجاع کریتیو را حفظ کرد',
    JSON.stringify(requestState.rows[0]),
  )

  const afterDelete = await api('GET', '/ads?placement=news-infeed')
  check(
    Array.isArray(afterDelete.body) && !afterDelete.body.some((ad) => ad.targetUrl === target),
    'آگهی آرشیوشده دیگر در /api/ads سرو نمی‌شود',
  )

  const restored = await api('POST', `/admin/ads/${creativeId}/restore`, { cookie: adminCookie })
  expectStatus(restored, 200, 'بازیابی آگهی آرشیوشده')
  check(restored.body?.deletedAt === null && restored.body?.isActive === true, 'آگهی بازیابی‌شده دوباره فعال است')
  const afterRestore = await api('GET', '/ads?placement=news-infeed')
  check(
    Array.isArray(afterRestore.body) && afterRestore.body.some((ad) => ad.targetUrl === target),
    'آگهی بازیابی‌شده دوباره در /api/ads دیده می‌شود',
  )

  // --- ۶) هم‌زمانی، audit و صف کامل -------------------------------
  const currentVersion = restored.body.version
  const stalePatch = await api('PATCH', `/admin/ads/${creativeId}`, {
    body: { title: 'TEST-FRESH نسخه قدیمی', version: currentVersion - 1 },
    cookie: adminCookie,
  })
  expectStatus(stalePatch, 409, 'ویرایش با نسخه قدیمی ۴۰۹ می‌دهد')
  check(stalePatch.body?.code === 'stale_version', 'کد تعارض نسخه stale_version است')

  const auditList = await api('GET', '/admin/audit?entityType=ad', { cookie: adminCookie })
  expectStatus(auditList, 200, 'تاریخچه تغییرات در دسترس است')
  check(
    auditList.body?.items?.some((entry) => entry.entityId === String(creativeId) && entry.action === 'ad.archive'),
    'رکورد آرشیو در تاریخچه ثبت شد',
  )

  const infoSubmit = await api('POST', '/ad-requests', {
    body: {
      advertiserName: 'TEST-FRESH نیازمند اطلاعات',
      contactName: 'آزمون صف',
      contactEmail: TEST_EMAIL,
      placementCode: 'article-bottom',
      type: 'text-link',
      title: 'TEST-FRESH لینک نیازمند اصلاح',
      targetUrl: 'https://example.com/fresh-needs-info',
    },
  })
  expectStatus(infoSubmit, 201, 'ثبت درخواست برای گردش‌کار اطلاعات')
  const infoId = infoSubmit.body.id

  const needsInfo = await api('POST', `/admin/ad-requests/${infoId}/needs-info`, {
    body: { note: 'لطفاً عنوان و تصویر را کامل کنید' },
    cookie: adminCookie,
  })
  expectStatus(needsInfo, 200, 'درخواست اطلاعات برای آگهی‌دهنده')
  check(needsInfo.body?.status === 'needs_info', 'وضعیت به needs_info رفت')
  const infoStatus = await api('GET', `/ad-requests/status/${infoSubmit.body.statusToken}`)
  expectStatus(infoStatus, 200, 'وضعیت عمومی needs_info در دسترس است')
  check(infoStatus.body?.reviewNote.includes('عنوان'), 'یادداشت اطلاعات بیشتر در صفحه عمومی دیده می‌شود')
  const outbox = await poolApi.query(
    "SELECT status FROM notification_outbox WHERE request_id = $1 AND template = 'request_needs_info'",
    [infoId],
  )
  check(outbox.rowCount === 1, 'اعلان درخواست اطلاعات در outbox ثبت شد')

  const editedContent = await api('PATCH', `/admin/ad-requests/${infoId}/content`, {
    body: {
      advertiserName: 'TEST-FRESH نیازمند اطلاعات',
      contactName: 'آزمون صف',
      contactEmail: TEST_EMAIL,
      placementCode: 'article-bottom',
      type: 'text-link',
      title: 'TEST-FRESH لینک اصلاح‌شده',
      description: '',
      sponsor: '',
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: 'https://example.com/fresh-needs-info',
      ctaLabel: '',
      version: needsInfo.body.version,
    },
    cookie: adminCookie,
  })
  expectStatus(editedContent, 200, 'ویرایش محتوای درخواست needs_info')
  check(
    editedContent.body?.status === 'pending' && editedContent.body?.title.includes('اصلاح‌شده'),
    'درخواست پس از اصلاح به صف بازگشت',
  )

  const meta = await api('PATCH', `/admin/ad-requests/${infoId}/meta`, {
    body: { assignedTo: login.body?.user?.id ?? null, internalNote: 'بررسی شد', version: editedContent.body.version },
    cookie: adminCookie,
  })
  expectStatus(meta, 200, 'واگذاری درخواست به مسئول')
  check(Boolean(meta.body?.assignedTo), 'شناسه مسئول ذخیره شد')

  const bulkIds = []
  for (const suffix of ['الف', 'ب']) {
    const created = await api('POST', '/ad-requests', {
      body: {
        advertiserName: `TEST-FRESH گروهی ${suffix}`,
        contactName: 'آزمون گروهی',
        contactEmail: TEST_EMAIL,
        placementCode: 'article-bottom',
        type: 'text-link',
        title: `TEST-FRESH گروهی ${suffix}`,
        targetUrl: `https://example.com/fresh-bulk-${suffix}`,
      },
    })
    bulkIds.push(created.body.id)
  }
  const bulk = await api('POST', '/admin/ad-requests/bulk', {
    body: { ids: bulkIds, action: 'needs_info', note: 'اطلاعات گروهی' },
    cookie: adminCookie,
  })
  expectStatus(bulk, 200, 'اقدام گروهی روی صف')
  check(bulk.body?.succeeded === 2 && bulk.body?.failed === 0, 'هر دو مورد گروهی انجام شد')

  // --- ۷) ظرفیت، زمان‌بندی و جایگزینی ------------------------------------
  await poolApi.query(
    `UPDATE ad_creatives SET is_active = false, version = version + 1
      WHERE id IN (
        SELECT cpl.creative_id FROM ad_creative_placements cpl
          JOIN ad_placements p ON p.id = cpl.placement_id
         WHERE p.code = 'article-bottom'
      )`,
  )
  await poolApi.query("UPDATE ad_placements SET max_items = 1 WHERE code = 'article-bottom'")
  const capacityIds = []
  for (const suffix of ['یک', 'دو']) {
    const created = await api('POST', '/ad-requests', {
      body: {
        advertiserName: `TEST-FRESH ظرفیت ${suffix}`,
        contactName: 'آزمون ظرفیت',
        contactEmail: TEST_EMAIL,
        placementCode: 'article-bottom',
        type: 'text-link',
        title: `TEST-FRESH ظرفیت ${suffix}`,
        targetUrl: `https://example.com/fresh-capacity-${suffix}`,
      },
    })
    capacityIds.push(created.body.id)
  }
  const firstApprove = await api('POST', `/admin/ad-requests/${capacityIds[0]}/approve`, {
    body: { durationDays: 7 },
    cookie: adminCookie,
  })
  expectStatus(firstApprove, 200, 'تأیید اول در جایگاه با ظرفیت یک')
  const dates = await poolApi.query(
    'SELECT starts_at, ends_at FROM ad_campaigns WHERE id = $1',
    [firstApprove.body.campaignId],
  )
  const duration = (new Date(dates.rows[0].ends_at) - new Date(dates.rows[0].starts_at)) / 86_400_000
  check(Math.abs(duration - 7) < 0.01, 'مدت کمپین برابر durationDays است', String(duration))

  const fullApprove = await api('POST', `/admin/ad-requests/${capacityIds[1]}/approve`, {
    body: {},
    cookie: adminCookie,
  })
  expectStatus(fullApprove, 409, 'تأیید بدون جایگزین در جایگاه پر ۴۰۹ می‌دهد')
  check(fullApprove.body?.code === 'placement_full', 'کد ظرفیت پر placement_full است')

  const replaceApprove = await api('POST', `/admin/ad-requests/${capacityIds[1]}/approve`, {
    body: { replaceCreativeId: firstApprove.body.creativeId },
    cookie: adminCookie,
  })
  expectStatus(replaceApprove, 200, 'تأیید با جایگزینی آگهی قبلی')
  const replacedState = await poolApi.query('SELECT is_active FROM ad_creatives WHERE id = $1', [
    firstApprove.body.creativeId,
  ])
  check(replacedState.rows[0]?.is_active === false, 'آگهی جایگزین‌شده خاموش شد')

  // --- ۸) تیم، گزارش و 2FA ------------------------------------------------
  const team = await api('GET', '/admin/team', { cookie: adminCookie })
  expectStatus(team, 200, 'فهرست تیم در دسترس است')
  check(team.body?.items?.some((member) => member.email === ADMIN_EMAIL), 'مدیر در فهرست تیم است')

  await poolApi.query(
    `INSERT INTO ad_stats_daily (day, creative_id, campaign_id, placement_id, impressions, clicks)
     SELECT current_date, $1, $2, cpl.placement_id, 100, 5
       FROM ad_creative_placements cpl WHERE cpl.creative_id = $1 LIMIT 1
     ON CONFLICT (day, creative_id, placement_id) DO UPDATE
       SET impressions = 100, clicks = 5`,
    [replaceApprove.body.creativeId, replaceApprove.body.campaignId],
  )
  const report = await api('GET', '/admin/reports/ads', { cookie: adminCookie })
  expectStatus(report, 200, 'گزارش تبلیغات در دسترس است')
  check(report.body?.totals?.impressions >= 100, 'گزارش نمایش را از آمار روزانه می‌خواند')

  const setup2fa = await api('POST', '/auth/2fa/setup', { cookie: adminCookie })
  expectStatus(setup2fa, 200, 'شروع تنظیم 2FA')
  check(Boolean(setup2fa.body?.qrDataUrl && setup2fa.body?.secret), 'QR و کلید 2FA ساخته شد')
  const totp = new TOTP({
    issuer: 'Tillsammans',
    label: ADMIN_EMAIL,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: Secret.fromBase32(setup2fa.body.secret),
  })
  const now = Date.now()
  const enable2fa = await api('POST', '/auth/2fa/enable', {
    body: { code: totp.generate({ timestamp: now - 30_000 }) },
    cookie: adminCookie,
  })
  expectStatus(enable2fa, 200, 'فعال‌سازی 2FA با کد TOTP')

  await api('POST', '/auth/logout', { cookie: adminCookie })
  const challenged = await api('POST', '/auth/login', { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } })
  expectStatus(challenged, 202, 'ورود با 2FA چالش می‌خواهد')
  check(challenged.body?.requires2fa === true, 'پاسخ ورود requires2fa دارد')
  const verified = await api('POST', '/auth/2fa/verify', {
    body: { challengeToken: challenged.body.challengeToken, code: totp.generate({ timestamp: now }) },
  })
  expectStatus(verified, 200, 'کد TOTP چالش را تأیید می‌کند')
  const twoFactorCookie = sessionCookie(verified)
  const afterTwoFactor = await api('GET', '/admin/stats', { cookie: twoFactorCookie })
  expectStatus(afterTwoFactor, 200, 'نشست پس از 2FA معتبر است')

  const disable2fa = await api('POST', '/auth/2fa/disable', {
    body: { password: ADMIN_PASSWORD, code: totp.generate({ timestamp: now + 30_000 }) },
    cookie: twoFactorCookie,
  })
  expectStatus(disable2fa, 200, 'غیرفعال‌سازی 2FA با رمز و کد')
  const plainLogin = await api('POST', '/auth/login', { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } })
  expectStatus(plainLogin, 200, 'ورود ساده پس از غیرفعال‌سازی 2FA')
}

async function performCleanup() {
  try {
    if (app) await app.close()
  } catch (error) {
    console.error(`! بستن اپ: ${error.message}`)
  }

  try {
    if (poolModule) await poolModule.closePool()
  } catch (error) {
    console.error(`! بستن pool: ${error.message}`)
  }

  if (!databaseMayExist) return true

  // اتصال تازه: اگر اتصال/اپ آزمون خراب شده باشد، حذف دیتابیس همچنان انجام می‌شود.
  try {
    const dropped = await withAdmin(async (client) => {
      await client.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`)
      const { rowCount } = await client.query(
        'SELECT 1 FROM pg_database WHERE datname = $1',
        [databaseName],
      )
      return rowCount === 0
    })

    if (dropped) {
      console.log(`✓ دیتابیس موقت ${databaseName} حذف شد`)
      return true
    }
    console.error(`✗ دیتابیس موقت ${databaseName} باقی ماند`)
    return false
  } catch (error) {
    console.error(`✗ حذف دیتابیس موقت ممکن نشد: ${error.message}`)
    return false
  }
}

// یک بار اجرا؛ فراخوانی دوباره (finally + سیگنال) دوباره DROP نمی‌فرستد.
function cleanup() {
  cleanupPromise ??= performCleanup()
  return cleanupPromise
}

// finally فقط خطاهای عادی را می‌گیرد؛ Ctrl+C/SIGTERM هم باید دیتابیس را پاک کند.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    interrupted = true
    console.error(`\n! ${signal} دریافت شد؛ پاک‌سازی دیتابیس موقت...`)
    cleanup().then(
      () => process.exit(1),
      () => process.exit(1),
    )
  })
}

try {
  await run()
  console.log(`\n✅ همه ${checks} بررسی روی دیتابیس تازه پاس شد.`)
} catch (error) {
  // پس از SIGINT، خطای «pool بسته شد» فقط پیامد توقف است و ارزش گزارش ندارد.
  if (!interrupted) {
    console.error(`\n✗ آزمون شکست خورد (${checks} بررسی موفق): ${error.message}`)
  }
  process.exitCode = 1
} finally {
  const dropped = await cleanup()
  if (!dropped) process.exitCode = 1
}
