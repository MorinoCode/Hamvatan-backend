import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { totpFor } from '../src/lib/twoFactor.js'

// ردیف‌های واقعی گزارش آگهی: یک کمپین با CTR بالا (پرچم suspicious) و یک
// کمپین بدون نمایش، کریتیو بدون عنوان در تقویم/تعارض‌ها/جست‌وجو و CSV.
// بازهٔ تاریخ مخصوص همین فایل است تا کش کوتاه گزارش روی نتیجه اثر نگذارد.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `residual-report-${runId}@example.test`
const PASSWORD = 'ResidualReportPass123'
const PLACEMENT = `residual-report-${runId}`

let app
let cookie
let from
let to
let placementId
const ids = { advertisers: [], campaigns: [], creatives: [], requests: [] }

async function api(method, url, { body } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.230',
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

async function makeCampaign({ label, title, day, impressions, clicks }) {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Residual report ${label} ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  ids.advertisers.push(advertiser.body.id)

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `Residual report ${label} ${runId}`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
      budgetTotal: 500,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  ids.campaigns.push(campaign.body.id)

  const ad = await api('POST', '/admin/ads', {
    body: {
      campaignId: campaign.body.id,
      type: 'text-link',
      title: `Residual report ${label} ${runId}`,
      description: 'توضیح',
      targetUrl: `https://example.test/${runId}/${label}`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      priority: 0,
      placementCodes: [PLACEMENT],
      isActive: true,
      queue: true,
    },
  })
  assert.equal(ad.status, 201, JSON.stringify(ad.body))
  const creativeId = ad.body.id
  ids.creatives.push(creativeId)

  // کریتیو باید فعال و به جایگاه وصل باشد تا در تقویم/تعارض‌ها دیده شود.
  await query('UPDATE ad_creatives SET title = $2, is_active = true WHERE id = $1', [
    creativeId,
    title,
  ])
  await query(
    `INSERT INTO ad_creative_placements (creative_id, placement_id)
     VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [creativeId, placementId],
  )
  await query(
    `INSERT INTO ad_stats_daily (day, creative_id, campaign_id, placement_id, impressions, clicks)
     VALUES (${day}, $1, $2, $3, $4, $5)
     ON CONFLICT (day, creative_id, placement_id)
     DO UPDATE SET impressions = EXCLUDED.impressions, clicks = EXCLUDED.clicks`,
    [creativeId, campaign.body.id, placementId, impressions, clicks],
  )
  return { advertiser: advertiser.body, campaign: campaign.body, creativeId }
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.231',
    payload: { displayName: `Residual report ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  const raw = signup.headers['set-cookie']
  cookie = (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])

  const placement = await query(
    `INSERT INTO ad_placements (code, label_fa, max_items, allowed_types, is_active)
     VALUES ($1, 'جایگاه گزارش باقی‌مانده', 5, ARRAY['text_link']::creative_type[], true)
     ON CONFLICT (code) DO UPDATE SET is_active = true
     RETURNING id`,
    [PLACEMENT],
  )
  placementId = placement.rows[0].id

  const window = await query('SELECT (current_date - 10)::text AS from, current_date::text AS to')
  from = window.rows[0].from
  to = window.rows[0].to

  const setup = await api('POST', '/api/auth/2fa/setup')
  assert.equal(setup.status, 200, JSON.stringify(setup.body))
  const secret = setup.body.secret
  const nowMs = Date.now()
  const enabled = await api('POST', '/api/auth/2fa/enable', {
    body: { code: totpFor(secret, EMAIL).generate({ timestamp: nowMs - 30_000 }) },
  })
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body))
  const rawSetCookie = enabled.headers['set-cookie']
  if (rawSetCookie) cookie = (Array.isArray(rawSetCookie) ? rawSetCookie[0] : rawSetCookie).split(';')[0]
  const stepUp = await api('POST', '/api/auth/step-up', {
    body: { password: PASSWORD, code: totpFor(secret, EMAIL).generate({ timestamp: nowMs }) },
  })
  assert.equal(stepUp.status, 200, JSON.stringify(stepUp.body))
})

after(async () => {
  if (ids.requests.length) {
    await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [ids.requests])
  }
  if (ids.creatives.length) {
    await query('DELETE FROM ad_stats_daily WHERE creative_id = ANY($1::bigint[])', [ids.creatives])
    await query('DELETE FROM ad_creative_placements WHERE creative_id = ANY($1::bigint[])', [
      ids.creatives,
    ])
    await query('DELETE FROM ad_creatives WHERE id = ANY($1::bigint[])', [ids.creatives])
  }
  if (ids.campaigns.length) {
    await query('DELETE FROM ad_campaigns WHERE id = ANY($1::bigint[])', [ids.campaigns])
  }
  if (ids.advertisers.length) {
    await query('DELETE FROM advertisers WHERE id = ANY($1::bigint[])', [ids.advertisers])
  }
  await query('DELETE FROM ad_placements WHERE id = $1', [placementId])
  await query('DELETE FROM ad_placements WHERE code = $1', [`residual-report-zero-${runId}`])
  await query('DELETE FROM user_recovery_codes WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

test('report flags a high ctr campaign and keeps a zero-impression one at zero', async () => {
  const busy = await makeCampaign({
    label: 'busy',
    title: 'Residual busy creative',
    day: 'current_date - 3',
    impressions: 250,
    clicks: 41,
  })
  const idle = await makeCampaign({
    label: 'idle',
    title: null,
    day: 'current_date - 2',
    impressions: 0,
    clicks: 0,
  })
  const integer = await makeCampaign({
    label: 'integer',
    title: 'Residual integer creative',
    day: 'current_date - 1',
    impressions: 10,
    clicks: 3,
  })

  // جایگاه دومی با صفر نمایش: شاخهٔ صفر در ctr گروه‌بندی جایگاه‌ها.
  const zeroPlacement = await query(
    `INSERT INTO ad_placements (code, label_fa, max_items, allowed_types, is_active)
     VALUES ($1, 'جایگاه بدون نمایش', 3, ARRAY['text_link']::creative_type[], false)
     ON CONFLICT (code) DO UPDATE SET is_active = false RETURNING id`,
    [`residual-report-zero-${runId}`],
  )
  await query(
    `INSERT INTO ad_stats_daily (day, creative_id, campaign_id, placement_id, impressions, clicks)
     VALUES (current_date - 4, $1, $2, $3, 0, 0)
     ON CONFLICT (day, creative_id, placement_id) DO NOTHING`,
    [idle.creativeId, idle.campaign.id, zeroPlacement.rows[0].id],
  )

  const response = await api('GET', `/admin/reports/ads?from=${from}&to=${to}`)
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.ok(response.body.series.some((row) => Number(row.impressions) === 250))

  const busyRow = response.body.campaigns.find((row) => String(row.id) === String(busy.campaign.id))
  assert.ok(busyRow, JSON.stringify(response.body.campaigns))
  assert.equal(busyRow.ctr, 16.4)
  assert.equal(busyRow.suspicious, true)

  const idleRow = response.body.campaigns.find((row) => String(row.id) === String(idle.campaign.id))
  assert.ok(idleRow, JSON.stringify(response.body.campaigns))
  assert.equal(idleRow.ctr, 0)
  assert.equal(idleRow.suspicious, false)

  // کریتیو بدون عنوان با رشتهٔ خالی و CTR محاسبه‌شده برمی‌گردد.
  const idleCreative = response.body.creatives.find((row) => String(row.id) === String(idle.creativeId))
  assert.ok(idleCreative, JSON.stringify(response.body.creatives))
  assert.equal(idleCreative.title, '')
  assert.equal(idleCreative.ctr, 0)

  const busyCreative = response.body.creatives.find((row) => String(row.id) === String(busy.creativeId))
  assert.ok(busyCreative, JSON.stringify(response.body.creatives))
  assert.equal(busyCreative.ctr, 16.4)

  const integerRow = response.body.campaigns.find((row) => String(row.id) === String(integer.campaign.id))
  assert.ok(integerRow, JSON.stringify(response.body.campaigns))
  assert.equal(integerRow.ctr, 30)
})

test('an empty report window still answers with empty series and zero totals', async () => {
  const response = await api('GET', '/admin/reports/ads?from=2000-01-01&to=2000-01-02')
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.deepEqual(response.body.series, [])
  assert.deepEqual(response.body.campaigns, [])
  assert.deepEqual(response.body.creatives, [])
  assert.equal(response.body.revenue.total, 0)
})

test('csv export formats decimals and falls back to the creative id', async () => {
  const response = await api('GET', `/admin/reports/ads/export.csv?from=${from}&to=${to}`)
  assert.equal(response.status, 200, String(response.body))
  assert.match(response.text, /"16\.40"/)
  // درصد صحیح بدون اعشار و روز بدون نمایش با صفر (نه NaN) نوشته می‌شود.
  assert.match(response.text, /"30"/)
  assert.match(response.text, /"0","0","0"/)
  const idle = ids.creatives[1]
  assert.ok(response.text.includes(`"${idle}"`), 'a creative without a title is exported by id')
  assert.match(response.text, /"day","impressions","clicks","ctr"/)
})

test('null-title creatives appear in the placement calendar and conflict list', async () => {
  const calendar = await api('GET', `/admin/placements/calendar?from=${from}&to=${to}`)
  assert.equal(calendar.status, 200, JSON.stringify(calendar.body))
  const placement = calendar.body.placements.find((row) => row.code === PLACEMENT)
  assert.ok(placement, JSON.stringify(calendar.body.placements.map((row) => row.code)))
  const idleBar = placement.bars.find((bar) => String(bar.creativeId) === String(ids.creatives[1]))
  assert.ok(idleBar, JSON.stringify(placement.bars))
  assert.equal(idleBar.title, '')

  const request = await api('POST', '/api/ad-requests', {
    body: {
      advertiserName: `Residual calendar ${runId}`,
      contactName: 'آزمون',
      contactPhone: '0700333777',
      placementCode: PLACEMENT,
      type: 'text-link',
      title: `Residual calendar ${runId}`,
      targetUrl: `https://example.test/${runId}/calendar`,
    },
  })
  assert.equal(request.status, 201, JSON.stringify(request.body))
  ids.requests.push(request.body.id)

  const conflicts = await api('GET', `/admin/ad-requests/${request.body.id}/conflicts`)
  assert.equal(conflicts.status, 200, JSON.stringify(conflicts.body))
  const idleConflict = conflicts.body.conflicts.find((row) => String(row.id) === String(ids.creatives[1]))
  assert.ok(idleConflict, JSON.stringify(conflicts.body.conflicts))
  assert.equal(idleConflict.title, '')
})

test('admin search labels a title-less request with its advertiser name', async () => {
  const request = await api('POST', '/api/ad-requests', {
    body: {
      advertiserName: `Residual unlabeled ${runId}`,
      contactName: 'آزمون',
      contactPhone: '0700333888',
      message: 'بدون عنوان',
    },
  })
  assert.equal(request.status, 201, JSON.stringify(request.body))
  ids.requests.push(request.body.id)
  await query('UPDATE ad_requests SET title = NULL WHERE id = $1', [request.body.id])

  const search = await api('GET', `/admin/search?q=${encodeURIComponent(`Residual unlabeled ${runId}`)}`)
  assert.equal(search.status, 200, JSON.stringify(search.body))
  const hit = search.body.results.find(
    (row) => row.kind === 'request' && String(row.id) === String(request.body.id),
  )
  assert.ok(hit, JSON.stringify(search.body.results))
  assert.equal(hit.label, `Residual unlabeled ${runId}`)
})
