import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import {
  FIXTURE_TOKENS,
  payloadDomains,
} from './fixtures/domainPayloads.mjs'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// قرارداد payload پنل ↔ بک‌اند برای خبر، آگهی کاری، کسب‌وکار، آگهی متفرقه و
// صف درخواست‌های آگهی. همان بدنه‌ای که build*Payload پنل می‌سازد اینجا روی
// سرور اجرا می‌شود و باید ۲۰۰/۲۰۱ بگیرد.
//
// چرا این تست: باگ «رد با یادداشت خالی → ۴۲۲» و کلاس «۴۲۲ بدون فیلد» فقط با
// کلیک انسانی پیدا شد. اختلاف «رشتهٔ خالی به جای null» هم همین‌جا دیده می‌شود،
// چون fixture بدنهٔ دقیق پنل را نگه می‌دارد و سرور آن را اعتبارسنجی می‌کند.
//
// fixture مشترک: shared/domainPayloads.mjs

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `domain-contract-${runId}@example.test`
const PASSWORD = 'DomainContractPass123'
const MARKER = `UI-CONTRACT-${runId}`
const categorySlug = (kind) => `contract-${kind}-${runId}`

const tokens = {
  [FIXTURE_TOKENS.newsCategory]: categorySlug('news'),
  [FIXTURE_TOKENS.jobCategory]: categorySlug('job'),
  [FIXTURE_TOKENS.classifiedCategory]: categorySlug('classified'),
  // categoryId عددی است؛ جایگزینی در before() با شناسهٔ واقعی انجام می‌شود.
  [FIXTURE_TOKENS.businessCategoryId]: '',
}

let app
let cookie
let placementCode = `contract-${runId}`
const createdIds = []
const createdRows = []
const createdCategories = []

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, body) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.210',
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

/** جایگزینی توکن‌ها در کل بدنه (فیلدهای تودرتو هم پشتیبانی می‌شوند). */
function resolveTokens(value) {
  if (typeof value === 'string' && value in tokens) return tokens[value]
  if (Array.isArray(value)) return value.map(resolveTokens)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveTokens(item)]))
  }
  return value
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()

  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.211',
    payload: { displayName: `Domain ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)

  // جایگاه خالی برای سناریوی «تأیید» صف؛ تأیید روی جایگاه عمومی ممکن است ۴۰۹ بگیرد.
  await query(
    `INSERT INTO ad_placements (code, label_fa, max_items, is_active, allowed_types)
     VALUES ($1, 'آزمون قرارداد', 1, true, ARRAY['banner']::creative_type[])
     ON CONFLICT (code) DO NOTHING`,
    [placementCode],
  )

  const newsSlug = tokens[FIXTURE_TOKENS.newsCategory]
  const jobSlugValue = tokens[FIXTURE_TOKENS.jobCategory]
  const classifiedSlug = tokens[FIXTURE_TOKENS.classifiedCategory]
  const businessSlug = categorySlug('business')

  await query('INSERT INTO news_categories (slug, name_fa) VALUES ($1, $2)', [newsSlug, 'دسته آزمون'])
  await query('INSERT INTO job_categories (slug, name_fa) VALUES ($1, $2)', [jobSlugValue, 'دسته آزمون'])
  await query('INSERT INTO classified_categories (slug, name_fa) VALUES ($1, $2)', [classifiedSlug, 'دسته آزمون'])
  const { rows: businessCategories } = await query(
    'INSERT INTO business_categories (slug, name_fa) VALUES ($1, $2) RETURNING id',
    [businessSlug, 'دسته آزمون'],
  )
  createdCategories.push(
    ['news_categories', newsSlug],
    ['job_categories', jobSlugValue],
    ['classified_categories', classifiedSlug],
    ['business_categories', businessSlug],
  )
  tokens[FIXTURE_TOKENS.businessCategoryId] = String(businessCategories[0].id)
})

after(async () => {
  // ردیف‌های ساخته‌شده در هر جدول، سپس پیش‌نیازها (FK).
  for (const row of createdRows) {
    await query(`DELETE FROM ${row.table} WHERE id = $1`, [row.id])
  }

  const { rows: requests } = createdIds.length
    ? await query(
        'SELECT id, creative_id, campaign_id FROM ad_requests WHERE id = ANY($1::bigint[])',
        [createdIds],
      )
    : { rows: [] }
  const ids = requests.map((row) => row.id)
  const creativeIds = requests.map((row) => row.creative_id).filter(Boolean)
  const campaignIds = requests.map((row) => row.campaign_id).filter(Boolean)
  const { rows: campaigns } = campaignIds.length
    ? await query('SELECT advertiser_id FROM ad_campaigns WHERE id = ANY($1::bigint[])', [campaignIds])
    : { rows: [] }
  const advertiserIds = campaigns.map((row) => row.advertiser_id).filter(Boolean)

  if (ids.length) {
    await query('DELETE FROM notification_outbox WHERE request_id = ANY($1::bigint[])', [ids])
    await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [ids])
  }
  if (creativeIds.length) {
    await query('DELETE FROM ad_creative_placements WHERE creative_id = ANY($1::bigint[])', [creativeIds])
    await query('DELETE FROM ad_creatives WHERE id = ANY($1::bigint[])', [creativeIds])
  }
  if (campaignIds.length) await query('DELETE FROM ad_campaigns WHERE id = ANY($1::bigint[])', [campaignIds])
  if (advertiserIds.length) await query('DELETE FROM advertisers WHERE id = ANY($1::bigint[])', [advertiserIds])
  await query('DELETE FROM ad_placements WHERE code = $1', [placementCode])

  for (const [table, slug] of createdCategories) {
    await query(`DELETE FROM ${table} WHERE slug = $1`, [slug])
  }
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

async function freshRequest(index) {
  const { rows } = await query(
    `INSERT INTO ad_requests
       (advertiser_name, contact_name, contact_email, contact_phone,
        placement_code, type, title, target_url, status)
     VALUES ($1, 'آزمون قرارداد', $2, '+46700000000', $3, 'banner', $4, $5, 'pending')
     RETURNING id, version`,
    [
      MARKER,
      `contract-${runId}-${index}@example.test`,
      placementCode,
      `${MARKER} ${index}`,
      `https://example.test/${runId}/${index}`,
    ],
  )
  createdIds.push(rows[0].id)
  return rows[0]
}

// ── صف درخواست‌های آگهی (بدنه‌های سرویس‌های صفحهٔ صف) ─────────────────────────
const queueDomain = payloadDomains.find((domain) => domain.key === 'adRequests')
assert.ok(queueDomain, 'دامنهٔ صف در fixture مشترک نیست')

for (const [index, entry] of queueDomain.cases.entries()) {
  test(`پنل → بک‌اند: ${queueDomain.label} — ${entry.name}`, async () => {
    const row = await freshRequest(index)
    const body = structuredClone(entry.body)
    if (entry.needsVersion) body.version = Number(row.version)

    const result = await api(entry.method, `/admin/ad-requests/${row.id}${entry.path}`, body)
    assert.equal(result.status, 200, `${entry.name}: ${JSON.stringify(result.body)}`)

    // اثر هر اقدام هم سنجیده می‌شود تا ۲۰۰ بودن بدون تغییر واقعی کافی نباشد.
    const statusByPath = {
      '/reject': 'rejected',
      '/needs-info': 'needs_info',
      '/approve': 'approved',
    }
    if (statusByPath[entry.path]) assert.equal(result.body.status, statusByPath[entry.path])
    if (entry.path === '/reject' && entry.body.note === null) assert.ok(!result.body.rejectionNote)
  })
}

// ── چهار دامنهٔ محتوایی (بدنهٔ build*Payload پنل) ─────────────────────────────
for (const domain of payloadDomains.filter((item) => item.builder)) {
  const created = {}

  for (const entry of domain.cases) {
    test(`پنل → بک‌اند: ${domain.label} — ${entry.name}`, async () => {
      const body = resolveTokens(structuredClone(entry.body))
      const url = entry.useCreated ? entry.path.replace(':id', created.id) : entry.path
      const result = await api(entry.method, url, body)
      // شناسه پیش از assertها نگه داشته می‌شود تا یک ولیدیشن ناموفق، تست بعدی
      // (PATCH :id) را به ۴۰۴ گمراه‌کننده تبدیل نکند.
      if (entry.create && result.body?.id) {
        created.id = result.body.id
        createdRows.push({ table: domain.table, id: result.body.id })
      }

      assert.equal(result.status, entry.expect, `${entry.name}: ${JSON.stringify(result.body)}`)
      if (entry.expectStatus) assert.equal(result.body.status, entry.expectStatus)
      if (entry.expectPublished !== undefined) {
        assert.equal(result.body.isPublished, entry.expectPublished)
      }
    })
  }
}
