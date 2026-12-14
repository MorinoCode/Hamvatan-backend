import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import pg from 'pg'
import { Secret, TOTP } from 'otpauth'

// آزمون پذیرش زنده: همین API و باندل ساخته‌شده پنل را مثل کاربر/مدیر واقعی
// صدا می‌زند. داده‌های آزمون در finally پاک می‌شوند؛ audit برای بررسی باقی می‌ماند.
const API = process.env.E2E_API_BASE ?? 'http://127.0.0.1:3000/api'
const PANEL = process.env.E2E_PANEL_BASE ?? 'http://localhost:5174'
const ORIGIN = 'http://localhost:5174'
const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL ?? 'admin@tillsamans.local'
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? 'TillsamsansAdmin123'
const runId = `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`
const email = `e2e-${runId}@example.com`
const teamEmail = `e2e-team-${runId}@example.com`
const password = `E2e-${runId}-Pass123`
const target = `https://example.com/e2e-${runId}`

let checks = 0
function pass(label) {
  checks += 1
  console.log(`✓ ${label}`)
}
function check(value, label, detail = '') {
  assert.ok(value, `${label}${detail ? ` — ${detail}` : ''}`)
  pass(label)
}

const jar = new Map()
function storeCookies(response) {
  const values = response.headers.getSetCookie?.() ?? []
  for (const value of values) {
    const pair = value.split(';')[0]
    const index = pair.indexOf('=')
    if (index > 0) jar.set(pair.slice(0, index), pair.slice(index + 1))
  }
}
function cookieHeader() {
  return [...jar.entries()].map(([key, value]) => `${key}=${value}`).join('; ')
}
async function raw(path, options = {}) {
  const headers = { ...(options.headers ?? {}) }
  if (options.cookie !== false) headers.cookie = cookieHeader()
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  if ((options.method ?? 'GET') !== 'GET') headers.origin = ORIGIN
  const response = await fetch(`${API}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  storeCookies(response)
  return response
}
async function api(path, options = {}) {
  const response = await raw(path, options)
  const text = await response.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  return { status: response.status, body, headers: response.headers }
}
function expect(result, status, label) {
  check(
    result.status === status,
    label,
    `انتظار ${status}، دریافت ${result.status}: ${JSON.stringify(result.body)}`,
  )
}

const db = new pg.Client({ connectionString: process.env.DATABASE_URL })
await db.connect()

let originalMax = null
let placementCode = 'home-hero'
let advertiserEmail = null
let adminId = null
const createdCreativeIds = []

try {
  // --- ۰) پنل ساخته‌شده و SPA fallback --------------------------------
  const panelRoot = await fetch(`${PANEL}/`)
  const panelHtml = await panelRoot.text()
  check(panelRoot.status === 200, 'ریشه پنل با ۲۰۰ سرو می‌شود')
  check(
    panelHtml.includes('/assets/') && !panelHtml.includes('/@vite/client'),
    'پنل، باندل ساخته‌شده را سرو می‌کند نه dev server',
  )
  for (const route of ['/team', '/audit', '/reports', '/ad-requests', '/ads', '/login']) {
    const response = await fetch(`${PANEL}${route}`)
    check(response.status === 200, `مسیر SPA ${route} با ۲۰۰ برمی‌گردد`)
  }
  const assetPaths = [...panelHtml.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map((match) => match[1])
    .filter((path) => path.startsWith('/assets/'))
  check(assetPaths.length > 0, 'HTML پنل حداقل یک asset ساخته‌شده دارد')
  for (const asset of assetPaths) {
    const response = await fetch(`${PANEL}${asset}`)
    check(response.status === 200, `asset پنل ${asset} با ۲۰۰ سرو می‌شود`)
  }
  const proxiedHealth = await fetch(`${PANEL}/api/health`)
  check(proxiedHealth.status === 200, 'پروکسی /api پنل به API زنده وصل است')

  // --- ۱) ورود مدیر ---------------------------------------------------
  const login = await api('/auth/login', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  })
  expect(login, 200, 'ورود مدیر روی API زنده')
  adminId = login.body?.user?.id
  check(Boolean(adminId), 'شناسه مدیر برگشت')

  // --- ۲) تنظیم ظرفیت جایگاه -------------------------------------------
  const placements = await api('/admin/placements')
  expect(placements, 200, 'دریافت جایگاه‌ها')
  const placement = placements.body.find((item) => item.code === placementCode)
  check(Boolean(placement), 'جایگاه home-hero پیدا شد')
  originalMax = placement.maxItems
  if (placement.liveAds > 0 || originalMax !== 1) {
    const patch = await api(`/admin/placements/${placementCode}`, {
      method: 'PATCH',
      body: { maxItems: 1 },
    })
    expect(patch, 200, 'تنظیم ظرفیت آزمایشی جایگاه')
    if (placement.liveAds > 0) {
      throw new Error('جایگاه home-hero آگهی زنده دارد؛ آزمون ظرفیت به جایگاه خالی نیاز دارد')
    }
  }

  // --- ۳) ثبت عمومی + needs_info + ویرایش + واگذاری -------------------
  const submit = await api('/ad-requests', {
    method: 'POST',
    body: {
      advertiserName: `E2E ${runId}`,
      contactName: 'E2E Reviewer',
      contactEmail: email,
      placementCode: 'news-infeed',
      type: 'sponsored-card',
      title: `E2E request ${runId}`,
      targetUrl: target,
    },
  })
  advertiserEmail = email
  expect(submit, 201, 'ثبت عمومی درخواست')
  const requestId = submit.body.id
  check(Boolean(submit.body.statusToken), 'درخواست توکن وضعیت دارد')
  const publicPending = await api(`/ad-requests/status/${submit.body.statusToken}`, { cookie: false })
  expect(publicPending, 200, 'صفحه وضعیت عمومی توکن معتبر')
  check(publicPending.body.status === 'pending', 'وضعیت عمومی pending است')
  const bogus = await api('/ad-requests/status/00000000-0000-4000-8000-000000000000', { cookie: false })
  expect(bogus, 404, 'توکن جعلی ۴۰۴ می‌دهد')

  const needsInfo = await api(`/admin/ad-requests/${requestId}/needs-info`, {
    method: 'POST',
    body: { note: 'لطفاً عنوان را کامل کنید' },
  })
  expect(needsInfo, 200, 'درخواست اطلاعات بیشتر')
  check(needsInfo.body.status === 'needs_info', 'وضعیت needs_info شد')
  const publicNeeds = await api(`/ad-requests/status/${submit.body.statusToken}`, { cookie: false })
  check(
    publicNeeds.body.status === 'needs_info' && publicNeeds.body.reviewNote.includes('عنوان'),
    'یادداشت needs_info در صفحه عمومی دیده می‌شود',
  )

  const content = await api(`/admin/ad-requests/${requestId}/content`, {
    method: 'PATCH',
    body: {
      advertiserName: `E2E ${runId}`,
      contactName: 'E2E Reviewer',
      contactEmail: email,
      placementCode: 'news-infeed',
      type: 'sponsored-card',
      title: `E2E request ${runId} ویرایش‌شده`,
      description: 'محتوای اصلاح‌شده',
      sponsor: '',
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: target,
      ctaLabel: 'بیشتر',
      version: needsInfo.body.version,
    },
  })
  expect(content, 200, 'ویرایش محتوای درخواست')
  check(content.body.status === 'pending', 'درخواست پس از ویرایش به pending برگشت')

  const meta = await api(`/admin/ad-requests/${requestId}/meta`, {
    method: 'PATCH',
    body: { assignedTo: adminId, internalNote: `E2E internal ${runId}`, version: content.body.version },
  })
  expect(meta, 200, 'واگذاری درخواست و یادداشت داخلی')
  check(meta.body.assignedTo === String(adminId), 'شناسه مسئول ذخیره شد')

  const stale = await api(`/admin/ad-requests/${requestId}/content`, {
    method: 'PATCH',
    body: {
      advertiserName: `E2E ${runId}`,
      contactName: 'E2E Reviewer',
      contactEmail: email,
      placementCode: 'news-infeed',
      type: 'sponsored-card',
      title: 'stale',
      description: '',
      sponsor: '',
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: target,
      ctaLabel: '',
      version: meta.body.version - 1,
    },
  })
  expect(stale, 409, 'نسخه قدیمی محتوا ۴۰۹ می‌دهد')
  check(stale.body.code === 'stale_version', 'کد تعارض stale_version است')

  const startsAt = new Date(Date.now() - 60_000).toISOString()
  const approve = await api(`/admin/ad-requests/${requestId}/approve`, {
    method: 'POST',
    body: { startsAt, durationDays: 10 },
  })
  expect(approve, 200, 'تأیید با زمان شروع و مدت')
  createdCreativeIds.push(approve.body.creativeId)
  const approvedCampaign = await api('/admin/campaigns')
  check(Array.isArray(approvedCampaign.body), 'لیست کمپین‌ها قابل خواندن است')
  const campaign = approvedCampaign.body.find((item) => item.id === String(approve.body.campaignId))
  check(Boolean(campaign), 'کمپین تأییدشده در لیست است')
  const days = (new Date(campaign.endsAt) - new Date(campaign.startsAt)) / 86_400_000
  check(Math.abs(days - 10) < 0.01, 'مدت کمپین ۱۰ روز است', String(days))
  const approvedStatus = await api(`/ad-requests/status/${submit.body.statusToken}`, { cookie: false })
  check(approvedStatus.body.status === 'approved', 'وضعیت عمومی approved شد')

  // --- ۴) archive/restore واقعی در جایگاه دیگر ------------------------
  const capacityA = await api('/ad-requests', {
    method: 'POST',
    body: {
      advertiserName: `E2E capacity A ${runId}`,
      contactName: 'E2E Capacity',
      contactEmail: email,
      placementCode,
      type: 'banner',
      title: `E2E banner ${runId}`,
      imageUrl: 'https://placehold.co/970x250/png',
      imageWidth: 970,
      imageHeight: 250,
      targetUrl: `${target}/banner`,
      ctaLabel: 'کلیک',
    },
  })
  expect(capacityA, 201, 'ثبت درخواست بنر برای آزمون ظرفیت')
  const placedA = await api(`/admin/ad-requests/${capacityA.body.id}/approve`, {
    method: 'POST',
    body: { durationDays: 5 },
  })
  expect(placedA, 200, 'تأیید بنر اول')
  createdCreativeIds.push(placedA.body.creativeId)
  const publicA = await api(`/ads?placement=${placementCode}`, { cookie: false })
  check(publicA.body.some((ad) => ad.targetUrl === `${target}/banner`), 'بنر در API عمومی دیده می‌شود')

  const archived = await api(`/admin/ads/${placedA.body.creativeId}`, { method: 'DELETE' })
  expect(archived, 200, 'آرشیو آگهی')
  const publicAfterArchive = await api(`/ads?placement=${placementCode}`, { cookie: false })
  check(
    !publicAfterArchive.body.some((ad) => ad.targetUrl === `${target}/banner`),
    'آگهی آرشیوشده فوراً از API عمومی حذف شد',
  )
  const restored = await api(`/admin/ads/${placedA.body.creativeId}/restore`, { method: 'POST' })
  expect(restored, 200, 'بازیابی آگهی')
  check(restored.body.isActive === true, 'آگهی بازیابی‌شده فعال شد')
  const publicAfterRestore = await api(`/ads?placement=${placementCode}`, { cookie: false })
  check(
    publicAfterRestore.body.some((ad) => ad.targetUrl === `${target}/banner`),
    'آگهی بازیابی‌شده به API عمومی برگشت',
  )

  // --- ۵) ظرفیت: پر شدن + جایگزینی -----------------------------------
  const capacityB = await api('/ad-requests', {
    method: 'POST',
    body: {
      advertiserName: `E2E capacity B ${runId}`,
      contactName: 'E2E Capacity',
      contactEmail: email,
      placementCode,
      type: 'banner',
      title: `E2E banner B ${runId}`,
      imageUrl: 'https://placehold.co/970x250/png',
      imageWidth: 970,
      imageHeight: 250,
      targetUrl: `${target}/banner-b`,
      ctaLabel: 'کلیک',
    },
  })
  const full = await api(`/admin/ad-requests/${capacityB.body.id}/approve`, { method: 'POST', body: {} })
  expect(full, 409, 'تأیید در جایگاه پر ۴۰۹ می‌دهد')
  check(full.body.code === 'placement_full', 'کد ظرفیت placement_full است')
  const replaced = await api(`/admin/ad-requests/${capacityB.body.id}/approve`, {
    method: 'POST',
    body: { replaceCreativeId: placedA.body.creativeId },
  })
  expect(replaced, 200, 'تأیید با جایگزینی آگهی قبلی')
  createdCreativeIds.push(replaced.body.creativeId)

  // --- ۶) رد ساخت‌یافته و اقدام گروهی ---------------------------------
  const rejectSubmit = await api('/ad-requests', {
    method: 'POST',
    body: {
      advertiserName: `E2E reject ${runId}`,
      contactName: 'E2E Reject',
      contactEmail: email,
      placementCode: 'article-bottom',
      type: 'text-link',
      title: `E2E reject ${runId}`,
      targetUrl: `${target}/reject`,
    },
  })
  expect(rejectSubmit, 201, 'ثبت درخواست برای رد')
  const rejected = await api(`/admin/ad-requests/${rejectSubmit.body.id}/reject`, {
    method: 'POST',
    body: { reason: 'incomplete', note: 'توضیح ناقص است' },
  })
  expect(rejected, 200, 'رد با دلیل ساخت‌یافته')
  check(
    rejected.body.rejectionReason === 'incomplete' && rejected.body.status === 'rejected',
    'دلیل و وضعیت رد ذخیره شد',
  )

  const bulkIds = []
  for (const suffix of ['A', 'B']) {
    const item = await api('/ad-requests', {
      method: 'POST',
      body: {
        advertiserName: `E2E bulk ${suffix} ${runId}`,
        contactName: 'E2E Bulk',
        contactEmail: email,
        placementCode: 'article-bottom',
        type: 'text-link',
        title: `E2E bulk ${suffix} ${runId}`,
        targetUrl: `${target}/bulk-${suffix}`,
      },
    })
    expect(item, 201, `ثبت مورد گروهی ${suffix}`)
    bulkIds.push(item.body.id)
  }
  const bulk = await api('/admin/ad-requests/bulk', {
    method: 'POST',
    body: { ids: bulkIds, action: 'needs_info', note: 'اطلاعات گروهی' },
  })
  expect(bulk, 200, 'اقدام گروهی needs_info')
  check(bulk.body.succeeded === 2 && bulk.body.failed === 0, 'هر دو مورد گروهی موفق شدند')

  // --- ۷) گزارش واقعی از رویداد عمومی --------------------------------
  const publicNews = await api('/ads?placement=news-infeed', { cookie: false })
  const approvedAd = publicNews.body.find((ad) => ad.targetUrl === target)
  check(Boolean(approvedAd), 'آگهی تأییدشده در API عمومی هست')
  const impression = await api('/ads/impressions', {
    method: 'POST',
    cookie: false,
    body: { adId: approvedAd.id, placement: 'news-infeed' },
  })
  const click = await api('/ads/clicks', {
    method: 'POST',
    cookie: false,
    body: { adId: approvedAd.id, placement: 'news-infeed' },
  })
  expect(impression, 200, 'ثبت نمایش عمومی')
  expect(click, 200, 'ثبت کلیک عمومی')
  await db.query('SELECT rollup_ad_stats(current_date)')
  const report = await api('/admin/reports/ads')
  expect(report, 200, 'گزارش تبلیغات')
  check(report.body.totals.impressions >= 1, 'گزارش نمایش واقعی دارد')
  check(report.body.totals.clicks >= 1, 'گزارش کلیک واقعی دارد')
  const csvResponse = await raw('/admin/reports/ads/export.csv')
  const csv = await csvResponse.text()
  const lines = csv.replace(/^\uFEFF/, '').trim().split(/\r?\n/)
  check(csvResponse.status === 200, 'خروجی CSV با ۲۰۰ برمی‌گردد')
  check(lines[0].includes('day') && lines[0].includes('impressions'), 'هدر CSV درست است')
  check(
    lines.some((line) => /^"?\d{4}-\d{2}-\d{2}"?,/.test(line)),
    'CSV حداقل یک ردیف روزانه دارد',
    JSON.stringify(lines.slice(0, 3)),
  )

  // --- ۸) تیم: تغییر نقش/وضعیت + جلوگیری از قفل‌شدن خود ----------------
  const teamSignup = await api('/auth/signup', {
    method: 'POST',
    body: { displayName: 'E2E Team', email: teamEmail, password },
  })
  expect(teamSignup, 201, 'ثبت‌نام عضو تیم آزمایشی')
  await db.query("UPDATE users SET role = 'moderator' WHERE email = $1", [teamEmail])
  // ثبت‌نام کوکی نشست عضو جدید را جایگزین کوکی مدیر می‌کند؛ دوباره وارد می‌شویم.
  const adminLoginAgain = await api('/auth/login', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  })
  expect(adminLoginAgain, 200, 'ورود دوباره مدیر پس از ثبت‌نام عضو')
  const team = await api('/admin/team')
  expect(team, 200, 'دریافت فهرست تیم')
  const member = team.body.items.find((item) => item.email === teamEmail)
  check(Boolean(member), 'عضو تیم آزمایشی در فهرست است')
  const demoted = await api(`/admin/team/${member.id}`, {
    method: 'PATCH',
    body: { role: 'member', version: member.version },
  })
  expect(demoted, 200, 'تغییر نقش عضو تیم')
  check(demoted.body.role === 'member', 'نقش به member تغییر کرد')
  const suspended = await api(`/admin/team/${member.id}`, {
    method: 'PATCH',
    body: { status: 'suspended', version: demoted.body.version },
  })
  expect(suspended, 200, 'تعلیق عضو تیم')
  check(suspended.body.status === 'suspended', 'وضعیت suspended شد')
  const selfDemote = await api(`/admin/team/${adminId}`, {
    method: 'PATCH',
    body: { role: 'member', version: 1 },
  })
  expect(selfDemote, 409, 'خودتنزلی مدیر رد می‌شود')
  check(selfDemote.body.code === 'self_lockout', 'کد خودتنزلی self_lockout است')

  // --- ۹) 2FA کامل: enroll، recovery، تکرار، disable -----------------
  const setup = await api('/auth/2fa/setup', { method: 'POST' })
  expect(setup, 200, 'شروع 2FA')
  const totp = new TOTP({
    issuer: 'Tillsammans',
    label: ADMIN_EMAIL,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: Secret.fromBase32(setup.body.secret),
  })
  const enabled = await api('/auth/2fa/enable', { method: 'POST', body: { code: totp.generate() } })
  expect(enabled, 200, 'فعال‌سازی 2FA')
  const recoveryCode = setup.body.recoveryCodes[0]
  await api('/auth/logout', { method: 'POST' })
  const challenge = await api('/auth/login', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  })
  expect(challenge, 202, 'ورود با 2FA چالش می‌خواهد')
  const recoveryLogin = await api('/auth/2fa/verify', {
    method: 'POST',
    body: { challengeToken: challenge.body.challengeToken, code: recoveryCode },
  })
  expect(recoveryLogin, 200, 'ورود با کد بازیابی')
  await api('/auth/logout', { method: 'POST' })
  const challenge2 = await api('/auth/login', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  })
  expect(challenge2, 202, 'چالش دوم برای آزمون تکرار کد')
  const reuse = await api('/auth/2fa/verify', {
    method: 'POST',
    body: { challengeToken: challenge2.body.challengeToken, code: recoveryCode },
  })
  expect(reuse, 401, 'استفاده دوم از کد بازیابی رد می‌شود')
  const totpLogin = await api('/auth/2fa/verify', {
    method: 'POST',
    body: { challengeToken: challenge2.body.challengeToken, code: totp.generate() },
  })
  expect(totpLogin, 200, 'ورود با کد TOTP پس از کد بازیابی')
  const disabled = await api('/auth/2fa/disable', {
    method: 'POST',
    body: { password: ADMIN_PASSWORD, code: totp.generate() },
  })
  expect(disabled, 200, 'غیرفعال‌سازی 2FA با رمز و کد')
  await api('/auth/logout', { method: 'POST' })
  const plain = await api('/auth/login', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  })
  expect(plain, 200, 'ورود ساده پس از غیرفعال‌سازی')

  // --- ۱۰) audit ------------------------------------------------------
  const audit = await api('/admin/audit?limit=100')
  expect(audit, 200, 'دریافت تاریخچه')
  const actions = new Set(audit.body.items.map((item) => item.action))
  for (const action of [
    'request.needs_info',
    'request.content_update',
    'request.meta_update',
    'request.approve',
    'request.reject',
    'ad.archive',
    'ad.restore',
    'team.update',
  ]) {
    check(actions.has(action), `audit عمل ${action} را دارد`)
  }
  const sample = audit.body.items.find((item) => item.action === 'ad.archive')
  check(Boolean(sample?.actor?.id === String(adminId)), 'actor رویداد audit درست است')
  check(Boolean(sample?.before && sample?.after), 'before/after رویداد audit پر است')
  check(Boolean(sample?.ipAddress), 'IP رویداد audit ثبت شده است')

  console.log(`\n✅ همه ${checks} بررسی E2E روی اپ زنده پاس شد.`)
} finally {
  // پاک‌سازی داده‌های آزمون؛ audit عمداً می‌ماند.
  try {
    await db.query('DELETE FROM notification_outbox WHERE request_id IN (SELECT id FROM ad_requests WHERE contact_email = $1)', [email])
    await db.query('DELETE FROM ad_requests WHERE contact_email = $1', [email])
    const advertisers = await db.query('SELECT id FROM advertisers WHERE lower(contact_email) = $1', [email])
    const advertiserIds = advertisers.rows.map((row) => row.id)
    if (advertiserIds.length) {
      const campaigns = await db.query('SELECT id FROM ad_campaigns WHERE advertiser_id = ANY($1::bigint[])', [advertiserIds])
      const campaignIds = campaigns.rows.map((row) => row.id)
      if (campaignIds.length) {
        await db.query('DELETE FROM ad_stats_daily WHERE campaign_id = ANY($1::bigint[])', [campaignIds])
        await db.query('DELETE FROM ad_impressions WHERE campaign_id = ANY($1::bigint[])', [campaignIds])
        await db.query('DELETE FROM ad_clicks WHERE campaign_id = ANY($1::bigint[])', [campaignIds])
        await db.query('DELETE FROM ad_creatives WHERE campaign_id = ANY($1::bigint[])', [campaignIds])
        await db.query('DELETE FROM ad_campaigns WHERE id = ANY($1::bigint[])', [campaignIds])
      }
      await db.query('DELETE FROM advertisers WHERE id = ANY($1::bigint[])', [advertiserIds])
    }
    await db.query('DELETE FROM users WHERE email = $1', [teamEmail])
    if (originalMax !== null) {
      await db.query('UPDATE ad_placements SET max_items = $2 WHERE code = $1', [placementCode, originalMax])
    }
    await db.query("DELETE FROM two_factor_challenges WHERE user_id = (SELECT id FROM users WHERE email = $1)", [ADMIN_EMAIL])
    await db.query(
      `UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL
        WHERE email = $1`,
      [ADMIN_EMAIL],
    )
    await db.query('DELETE FROM user_recovery_codes WHERE user_id = (SELECT id FROM users WHERE email = $1)', [ADMIN_EMAIL])
  } catch (error) {
    console.error(`! cleanup: ${error.message}`)
  }
  await db.end().catch(() => {})
}
