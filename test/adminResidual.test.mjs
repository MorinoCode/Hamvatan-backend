import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// اعتبارسنجی‌های باقی‌ماندهٔ پنل: بازهٔ ظرفیت، اسلاگ جایگاه، قالب ناسازگار،
// درخواست بدون جایگاه واقعی و خطای هر ردیف در عملیات گروهی.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `residual2-${runId}@example.test`
const PASSWORD = 'Residual2Pass123'

let app
let cookie
let placementCode = 'article-bottom'
// جایگاهی که کارت هم‌شکل محتوا را نمی‌پذیرد؛ برای سنجش «قالب ناسازگار»
// لازم است، چون پایان خبر حالا خودش کارت را قبول می‌کند (migration 044).
let bannerOnlyPlacementCode = 'news-bottom'
const created = { requests: [], campaigns: [], advertisers: [], ads: [] }

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.120',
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
    remoteAddress: '203.0.113.121',
    payload: { displayName: `Residual2 ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)

  const placement = await query(
    "SELECT code FROM ad_placements WHERE is_active AND 'text_link' = ANY(allowed_types) ORDER BY id LIMIT 1",
  )
  placementCode = placement.rows[0]?.code ?? placementCode
  const bannerOnly = await query(
    `SELECT code FROM ad_placements
      WHERE is_active
        AND 'banner' = ANY(allowed_types)
        AND NOT ('sponsored_card' = ANY(allowed_types))
      ORDER BY id LIMIT 1`,
  )
  bannerOnlyPlacementCode = bannerOnly.rows[0]?.code ?? bannerOnlyPlacementCode
})

after(async () => {
  if (created.requests.length) {
    await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [created.requests])
  }
  if (created.campaigns.length) {
    await query('UPDATE ad_creatives SET deleted_at = now() WHERE campaign_id = ANY($1::bigint[])', [
      created.campaigns,
    ])
    await query('DELETE FROM ad_campaigns WHERE id = ANY($1::bigint[])', [created.campaigns])
  }
  if (created.advertisers.length) {
    await query('DELETE FROM advertisers WHERE id = ANY($1::bigint[])', [created.advertisers])
  }
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

async function submitRequest(label, placement = placementCode) {
  const response = await api('POST', '/api/ad-requests', {
    body: {
      advertiserName: `Residual2 ${label} ${runId}`,
      contactName: 'آزمون',
      contactEmail: `residual2-${label}-${runId}@example.test`,
      placementCode: placement,
      type: 'text-link',
      title: `Residual2 ${label} ${runId}`,
      targetUrl: `https://example.test/${runId}`,
    },
  })
  if (response.status === 201) created.requests.push(response.body.id)
  return response
}

test('capacity range rejects impossible dates and inverted ranges', async () => {
  const badFrom = await api('GET', '/admin/placements/capacity?from=2026-13-45')
  assert.equal(badFrom.status, 422, JSON.stringify(badFrom.body))

  const badTo = await api('GET', '/admin/placements/capacity?from=2026-01-01&to=2026-13-45')
  assert.equal(badTo.status, 422, JSON.stringify(badTo.body))

  const inverted = await api('GET', '/admin/placements/capacity?from=2026-03-10&to=2026-03-01')
  assert.equal(inverted.status, 422, JSON.stringify(inverted.body))

  const tooLong = await api('GET', '/admin/placements/capacity?from=2026-01-01&to=2027-01-01')
  assert.equal(tooLong.status, 422, JSON.stringify(tooLong.body))
})

test('placement code that is not a slug is a 404, not a crash', async () => {
  const response = await api('PATCH', '/admin/placements/@@@', { body: { maxItems: 2 } })
  assert.equal(response.status, 404, JSON.stringify(response.body))
})

test('a request placement is protected by the database foreign key', async () => {
  const request = await submitRequest('noplace')
  assert.equal(request.status, 201, JSON.stringify(request.body))

  // placement_code کلید خارجی دارد؛ درخواست هرگز به جایگاه ناموجود اشاره نمی‌کند.
  await assert.rejects(
    query('UPDATE ad_requests SET placement_code = $2 WHERE id = $1', [
      request.body.id,
      `ghost-placement-${runId}`,
    ]),
    (error) => error.code === '23503',
  )

  const conflicts = await api('GET', `/admin/ad-requests/${request.body.id}/conflicts`)
  assert.equal(conflicts.status, 200, JSON.stringify(conflicts.body))
  assert.equal(conflicts.body.placement.code, placementCode)
})

test('content patch rejects a creative format the placement does not accept', async () => {
  const request = await submitRequest('format')
  assert.equal(request.status, 201, JSON.stringify(request.body))
  const { rows } = await query('SELECT version FROM ad_requests WHERE id = $1', [request.body.id])

  await query("UPDATE ad_placements SET allowed_types = ARRAY['banner']::creative_type[] WHERE code = $1", [
    bannerOnlyPlacementCode,
  ])
  try {
    const response = await api('PATCH', `/admin/ad-requests/${request.body.id}/content`, {
      body: {
        version: Number(rows[0].version),
        advertiserName: `Residual2 format ${runId}`,
        contactName: 'آزمون',
        contactEmail: `residual2-format-${runId}@example.test`,
        placementCode: bannerOnlyPlacementCode,
        type: 'sponsored-card',
        imageUrl: null,
        imageWidth: null,
        imageHeight: null,
        targetUrl: null,
      },
    })
    assert.equal(response.status, 422, JSON.stringify(response.body))
  } finally {
    await query(
      "UPDATE ad_placements SET allowed_types = ARRAY['banner', 'sponsored_card', 'text_link']::creative_type[] WHERE code = $1",
      [bannerOnlyPlacementCode],
    )
  }
})

test('bulk action reports a per-row error for a missing request', async () => {
  const response = await api('POST', '/admin/ad-requests/bulk', {
    body: { ids: ['987654321'], action: 'approve' },
  })
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.equal(response.body.results[0].ok, false)
  assert.equal(typeof response.body.results[0].code, 'string')
})

test('listing approve works without a body and rejects an unknown listing', async () => {
  const unknown = await api('POST', '/admin/listings/job/987654321/approve', { body: undefined })
  assert.ok(unknown.status >= 400 && unknown.status < 500, JSON.stringify(unknown.body))

  const jobCategory = (await query('SELECT slug FROM job_categories WHERE is_active ORDER BY id LIMIT 1'))
    .rows[0]?.slug
  if (!jobCategory) return
  const job = await api('POST', '/admin/jobs', {
    body: {
      title: `Residual2 job ${runId}`,
      categorySlug: jobCategory,
      slug: null,
      citySlug: null,
      employmentType: 'full-time',
      companyName: `Residual2 ${runId}`,
      description: 'شرح شغل برای آزمون تأیید بدون بدنه.',
      salaryMin: null,
      salaryMax: null,
      salaryPeriod: null,
      contactEmail: `residual2-job-${runId}@example.test`,
      applyUrl: null,
      status: 'pending_review',
      publishedAt: null,
      expiresAt: null,
    },
  })
  assert.equal(job.status, 201, JSON.stringify(job.body))
  const approved = await api('POST', `/admin/listings/job/${job.body.id}/approve`, { body: undefined })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))
  await query('DELETE FROM job_ads WHERE id = $1', [job.body.id])
})

test('ad request list mixes pending and approved rows in the work column', async () => {
  const pending = await submitRequest('mixed-a')
  assert.equal(pending.status, 201, JSON.stringify(pending.body))
  const approved = await submitRequest('mixed-b')
  assert.equal(approved.status, 201, JSON.stringify(approved.body))

  // وضعیت با SQL عوض می‌شود تا تست به ظرفیت جایگاه (که تست‌های دیگر پر
  // می‌کنند) وابسته نباشد؛ آنچه اینجا سنجیده می‌شود ستون کارِ فهرست است.
  await query("UPDATE ad_requests SET status = 'approved' WHERE id = $1", [approved.body.id])

  const list = await api('GET', `/admin/ad-requests?q=Residual2%20mixed&limit=10`)
  assert.equal(list.status, 200, JSON.stringify(list.body))
  const statuses = new Set(list.body.items.map((item) => item.status))
  assert.ok(statuses.size >= 2, [...statuses].join(','))
})
