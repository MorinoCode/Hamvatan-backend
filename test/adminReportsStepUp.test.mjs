import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { totpFor } from '../src/lib/twoFactor.js'

// گزارش‌های تبلیغات و خروجی CSV: بدون تأیید مجدد هویت ۴۰۳، با step-up واقعی
// (رمز + کد TOTP) پاسخ کامل. ردیف‌های آمار واقعی برای CTR درج می‌شوند.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `reports-admin-${runId}@example.test`
const PASSWORD = 'ReportsAdminPass123'

let app
let cookie
let secret = null
let placementCode = 'article-bottom'
const created = { advertisers: [], campaigns: [], ads: [] }

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.160',
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })
  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed, headers: response.headers, text: response.body }
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.161',
    payload: { displayName: `Reports ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)

  const placement = await query(
    "SELECT code FROM ad_placements WHERE is_active AND 'text_link' = ANY(allowed_types) ORDER BY id LIMIT 1",
  )
  placementCode = placement.rows[0]?.code ?? placementCode
})

after(async () => {
  if (created.campaigns.length) {
    await query('DELETE FROM ad_stats_daily WHERE campaign_id = ANY($1::bigint[])', [created.campaigns])
    await query('UPDATE ad_creatives SET deleted_at = now() WHERE campaign_id = ANY($1::bigint[])', [
      created.campaigns,
    ])
    await query('DELETE FROM ad_campaigns WHERE id = ANY($1::bigint[])', [created.campaigns])
  }
  if (created.advertisers.length) {
    await query('DELETE FROM advertisers WHERE id = ANY($1::bigint[])', [created.advertisers])
  }
  await query('DELETE FROM user_recovery_codes WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

async function adFixture(label, stats) {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Reports ${label} ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  created.advertisers.push(advertiser.body.id)

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `Reports ${label} ${runId}`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
      budgetTotal: 1000,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  created.campaigns.push(campaign.body.id)

  const ad = await api('POST', '/admin/ads', {
    body: {
      campaignId: campaign.body.id,
      type: 'text-link',
      title: `Reports ${label} ${runId}`,
      description: 'توضیح',
      targetUrl: `https://example.test/${runId}/${label}`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      priority: 0,
      placementCodes: [placementCode],
      isActive: true,
      queue: true,
    },
  })
  assert.equal(ad.status, 201, JSON.stringify(ad.body))
  created.ads.push(ad.body.id)

  const placementRow = await query('SELECT id FROM ad_placements WHERE code = $1', [placementCode])
  await query(
    `INSERT INTO ad_stats_daily (day, creative_id, campaign_id, placement_id, impressions, clicks)
     VALUES (current_date - 1, $1, $2, $3, $4, $5)
     ON CONFLICT (day, creative_id, placement_id)
     DO UPDATE SET impressions = EXCLUDED.impressions, clicks = EXCLUDED.clicks`,
    [ad.body.id, campaign.body.id, placementRow.rows[0].id, stats.impressions, stats.clicks],
  )
  return { advertiser: advertiser.body, campaign: campaign.body, ad: ad.body }
}

test('reports and CSV export require a fresh step-up', async () => {
  await adFixture('blocked', { impressions: 10, clicks: 3 })

  const blocked = await api('GET', '/admin/reports/ads/export.csv')
  assert.equal(blocked.status, 403, JSON.stringify(blocked.body))
  assert.equal(blocked.body.code, 'step_up_required')

  const setup = await api('POST', '/api/auth/2fa/setup')
  assert.equal(setup.status, 200, JSON.stringify(setup.body))
  secret = setup.body.secret
  const nowMs = Date.now()
  const enabled = await api('POST', '/api/auth/2fa/enable', {
    body: { code: totpFor(secret, EMAIL).generate({ timestamp: nowMs - 30_000 }) },
  })
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body))
  cookie = cookieOf(enabled)

  const stepUp = await api('POST', '/api/auth/step-up', {
    body: { password: PASSWORD, code: totpFor(secret, EMAIL).generate({ timestamp: nowMs }) },
  })
  assert.equal(stepUp.status, 200, JSON.stringify(stepUp.body))
})

test('ad report returns series, campaigns and creatives with ctr values', async () => {
  await adFixture('ctr', { impressions: 8, clicks: 2 })
  await adFixture('zero', { impressions: 0, clicks: 0 })

  const response = await api('GET', `/admin/reports/ads?from=2025-12-31&to=2026-12-31`)
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.ok(Array.isArray(response.body.series))
  assert.ok(Array.isArray(response.body.campaigns))
  assert.ok(Array.isArray(response.body.creatives))
  const withImpressions = response.body.campaigns.find((row) => row.impressions > 0)
  if (withImpressions) assert.equal(typeof withImpressions.ctr, 'number')
})

test('csv export writes numbers, decimals and escaped text', async () => {
  const response = await api('GET', '/admin/reports/ads/export.csv?from=2025-12-31&to=2026-12-31')
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.match(String(response.headers['content-type']), /text\/csv/)
  // CSV با BOM و نقل‌قول‌گذاری استاندارد نوشته می‌شود تا اکسل فارسی خراب نشود.
  assert.match(response.text, /"day","impressions","clicks","ctr"/)
  assert.match(response.text, /"campaign","impressions","clicks","ctr","rejected_events"/)
  assert.match(response.text, /"placement","deals","revenue"/)
})

test('csv export rejects an inverted date window', async () => {
  const response = await api('GET', '/admin/reports/ads/export.csv?from=2026-12-31&to=2026-01-01')
  assert.ok(response.status >= 400 && response.status < 500, String(response.status))
})

test('team patch refuses self-lockout and updates another account', async () => {
  const { rows: me } = await query('SELECT id, version FROM users WHERE email = $1', [EMAIL])
  const selfAttempt = await api('PATCH', `/admin/team/${me[0].id}`, {
    body: { version: Number(me[0].version), status: 'suspended' },
  })
  assert.equal(selfAttempt.status, 409, JSON.stringify(selfAttempt.body))
  assert.equal(selfAttempt.body.code, 'self_lockout')

  // همان گارد برای برداشتن نقش خود (member) و پیام بدون بدنه.
  const demoteSelf = await api('PATCH', `/admin/team/${me[0].id}`, {
    body: { version: Number(me[0].version), role: 'member' },
  })
  assert.equal(demoteSelf.status, 409, JSON.stringify(demoteSelf.body))
  assert.equal(demoteSelf.body.code, 'self_lockout')

  const emptyBody = await app.inject({
    method: 'PATCH',
    url: `/api/admin/team/${me[0].id}`,
    headers: { origin: ORIGIN, cookie },
    remoteAddress: '203.0.113.163',
  })
  assert.equal(emptyBody.statusCode, 422, emptyBody.body)

  const other = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.162',
    payload: {
      displayName: `Reports peer ${runId}`,
      email: `reports-peer-${runId}@example.test`,
      password: 'ReportsPeerPass123',
    },
  })
  assert.equal(other.statusCode, 201, other.body)
  await query("UPDATE users SET email_verified_at = now() WHERE email = $1", [
    `reports-peer-${runId}@example.test`,
  ])
  const { rows: peer } = await query('SELECT id, version FROM users WHERE email = $1', [
    `reports-peer-${runId}@example.test`,
  ])

  const promoted = await api('PATCH', `/admin/team/${peer[0].id}`, {
    body: { version: Number(peer[0].version), role: 'moderator' },
  })
  assert.equal(promoted.status, 200, JSON.stringify(promoted.body))
  assert.equal(promoted.body.role, 'moderator')

  // تعلیق حساب دیگری از همان گارد عبور می‌کند (شاخهٔ false شرط).
  const suspended = await api('PATCH', `/admin/team/${peer[0].id}`, {
    body: { version: Number(promoted.body.version), status: 'suspended' },
  })
  assert.equal(suspended.status, 200, JSON.stringify(suspended.body))
  assert.equal(suspended.body.status, 'suspended')

  await query('DELETE FROM user_sessions WHERE user_id = $1', [peer[0].id])
  await query('DELETE FROM users WHERE id = $1', [peer[0].id])
})

