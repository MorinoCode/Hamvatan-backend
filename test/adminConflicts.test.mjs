import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// بخش «تداخل جایگاه» درخواست تبلیغ: فهرست آگهی‌های فعالِ هم‌پوشان باید با
// شناسه و عنوان رشته‌ای برگردد. اگر دیتابیس از قبل آگهی فعال روی جایگاهی دارد
// همان استفاده می‌شود؛ وگرنه یک آگهی واقعی ساخته می‌شود.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `conflicts-admin-${runId}@example.test`
const PASSWORD = 'ConflictsPass123'

let app
let cookie
const cleanup = { advertisers: [], campaigns: [], requests: [] }

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, admin = true, origin } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      ...(origin ? { origin } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(admin ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.250',
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })
  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed }
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.251',
    payload: { displayName: `Conflicts ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)
})

after(async () => {
  if (cleanup.requests.length) {
    await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [cleanup.requests])
  }
  if (cleanup.campaigns.length) {
    await query('UPDATE ad_creatives SET deleted_at = now() WHERE campaign_id = ANY($1::bigint[])', [
      cleanup.campaigns,
    ])
    await query('DELETE FROM ad_campaigns WHERE id = ANY($1::bigint[])', [cleanup.campaigns])
  }
  if (cleanup.advertisers.length) {
    await query('DELETE FROM advertisers WHERE id = ANY($1::bigint[])', [cleanup.advertisers])
  }
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

async function placementWithLiveCreative() {
  const { rows } = await query(
    `SELECT p.code
       FROM ad_creative_placements cpl
       JOIN ad_creatives cr ON cr.id = cpl.creative_id
       JOIN ad_campaigns cp ON cp.id = cr.campaign_id
       JOIN ad_placements p ON p.id = cpl.placement_id
      WHERE cr.is_active AND cr.deleted_at IS NULL AND cp.status = 'active'
        AND cp.starts_at < now() AND cp.ends_at > now()
      LIMIT 1`,
  )
  return rows[0]?.code ?? null
}

async function codeWithCapacity() {
  const { rows } = await query(
    "SELECT code FROM ad_placements WHERE is_active AND 'text_link' = ANY(allowed_types) ORDER BY id",
  )
  for (const row of rows) {
    const advertiser = await api('POST', '/admin/advertisers', {
      body: { name: `Conflicts ${runId} ${row.code}`, contactEmail: null, websiteUrl: null },
    })
    if (advertiser.status !== 201) continue
    cleanup.advertisers.push(advertiser.body.id)

    const campaign = await api('POST', '/admin/campaigns', {
      body: {
        advertiserId: advertiser.body.id,
        name: `Conflicts ${runId}`,
        status: 'active',
        startsAt: new Date(Date.now() - 86_400_000).toISOString(),
        endsAt: new Date(Date.now() + 20 * 86_400_000).toISOString(),
        budgetTotal: 1000,
      },
    })
    if (campaign.status !== 201) continue
    cleanup.campaigns.push(campaign.body.id)

    const ad = await api('POST', '/admin/ads', {
      body: {
        campaignId: campaign.body.id,
        type: 'text-link',
        title: `Conflicts ${runId}`,
        description: 'توضیح آزمون',
        sponsor: 'conflicts',
        targetUrl: `https://example.test/${runId}`,
        imageUrl: null,
        imageWidth: null,
        imageHeight: null,
        priority: 0,
        placementCodes: [row.code],
        isActive: true,
      },
    })
    if (ad.status === 201) return row.code
  }
  return null
}

test('conflicts lists overlapping active creatives with string ids', async () => {
  const code = (await placementWithLiveCreative()) ?? (await codeWithCapacity())
  assert.ok(code, 'no placement with a live creative or free capacity')

  const request = await api('POST', '/api/ad-requests', {
    admin: false,
    origin: ORIGIN,
    body: {
      advertiserName: `Conflicts ${runId}`,
      contactName: 'آزمون',
      contactEmail: `conf-${runId}@example.test`,
      placementCode: code,
      type: 'text-link',
      title: `Conflicts ${runId}`,
      targetUrl: `https://example.test/${runId}`,
    },
  })
  assert.equal(request.status, 201, JSON.stringify(request.body))
  cleanup.requests.push(request.body.id)

  const response = await api('GET', `/admin/ad-requests/${request.body.id}/conflicts?days=10`)
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.equal(response.body.placement.code, code)
  assert.ok(response.body.booked >= 1)
  assert.ok(Array.isArray(response.body.conflicts))
  assert.equal(typeof response.body.conflicts[0].id, 'string')
  assert.equal(typeof response.body.conflicts[0].title, 'string')
  assert.equal(typeof response.body.conflicts[0].campaignName, 'string')

  const badDays = await api('GET', `/admin/ad-requests/${request.body.id}/conflicts?days=abc`)
  assert.equal(badDays.status, 422)

  const badStart = await api('GET', `/admin/ad-requests/${request.body.id}/conflicts?startsAt=not-a-date`)
  assert.equal(badStart.status, 422)
})
