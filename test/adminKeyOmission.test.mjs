import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// کلیدهای اختیاری وقتی ارسال نمی‌شوند: اسکیما باید null بگذارد (نه خطا) و پنل
// باید همان کدی را برگرداند که برای null برمی‌گرداند.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `omit-admin-${runId}@example.test`
const PASSWORD = 'OmitAdminPass123'
const EMPTY_PLACEMENT = `p3empty-${runId}`
const EMPTY_CATEGORY = `p3empty-${runId}`

let app
let cookie
let jobCategory = null
let newsSource = null
const ids = {}

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, auth = true } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(auth !== false && cookie ? { cookie } : {}),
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
  return { status: response.statusCode, body: parsed }
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.231',
    payload: { displayName: `Omit ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)
  jobCategory = (await query('SELECT slug FROM job_categories WHERE is_active ORDER BY id LIMIT 1')).rows[0]
    ?.slug
  newsSource = (await query('SELECT slug FROM news_sources ORDER BY id LIMIT 1')).rows[0]?.slug
  ids.category = (await query('SELECT id, slug FROM news_categories ORDER BY id LIMIT 1')).rows[0]

  await query(
    `INSERT INTO ad_placements (code, label_fa, allowed_types, max_items, is_active)
     VALUES ($1, 'جایگاه خالی آزمون', ARRAY['text_link']::creative_type[], 2, true)`,
    [EMPTY_PLACEMENT],
  )
  await query(
    `INSERT INTO news_categories (slug, name_fa, is_active) VALUES ($1, '', true)`,
    [EMPTY_CATEGORY],
  )
  await query(
    `INSERT INTO news_articles (slug, title, summary, body, category_id, status, published_at)
     SELECT $1, 'Blank category news', 'خلاصه', 'متن', id, 'published', now()
       FROM news_categories WHERE slug = $2`,
    [`p3omit-${runId}`, EMPTY_CATEGORY],
  )
})

after(async () => {
  await query('DELETE FROM news_articles WHERE slug = $1', [`p3omit-${runId}`])
  await query('DELETE FROM news_categories WHERE slug = $1', [EMPTY_CATEGORY])
  await query('DELETE FROM ad_placements WHERE code = $1', [EMPTY_PLACEMENT])
  if (ids.ad) await query('UPDATE ad_creatives SET deleted_at = now() WHERE id = $1', [ids.ad])
  if (ids.campaign) await query('DELETE FROM ad_campaigns WHERE id = $1', [ids.campaign])
  if (ids.advertiser) await query('DELETE FROM advertisers WHERE id = $1', [ids.advertiser])
  if (ids.news) await query('DELETE FROM news_articles WHERE id = $1', [ids.news])
  if (ids.job) await query('DELETE FROM job_ads WHERE id = $1', [ids.job])
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

test('an empty placement returns an empty board, not a 404', async () => {
  const board = await api('GET', `/api/ads?placement=${EMPTY_PLACEMENT}`, { auth: false })
  assert.equal(board.status, 200, JSON.stringify(board.body))
  assert.deepEqual(board.body, [])
})

test('a news category with a blank name appears with a null name', async () => {
  const sitemap = await api('GET', '/api/sitemap/news-categories', { auth: false })
  assert.equal(sitemap.status, 200)
  const item = sitemap.body.items.find((row) => row.slug === EMPTY_CATEGORY)
  assert.ok(item, 'the blank-name category must be listed')
  assert.equal(item.name, null)
})

test('null optional keys are stored as null and a missing budget is rejected', async () => {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `Omit ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  ids.advertiser = advertiser.body.id
  assert.ok(!advertiser.body.contactEmail)
  assert.ok(!advertiser.body.websiteUrl)

  // بدون کلید budgetTotal اسکیما رد می‌کند؛ null یعنی «بدون بودجه».
  const noBudget = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `Omit ${runId} no budget`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
    },
  })
  assert.equal(noBudget.status, 422, JSON.stringify(noBudget.body))
  assert.ok(noBudget.body.fields?.budgetTotal, JSON.stringify(noBudget.body))

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `Omit ${runId}`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      budgetTotal: null,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  ids.campaign = campaign.body.id
  assert.ok(!campaign.body.budgetTotal)

  const ad = await api('POST', '/admin/ads', {
    body: {
      campaignId: campaign.body.id,
      type: 'text-link',
      title: `Omit ${runId} ad`,
      description: 'توضیح',
      targetUrl: `https://example.test/${runId}`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      priority: 0,
      placementCodes: [EMPTY_PLACEMENT],
      isActive: false,
      queue: true,
    },
  })
  assert.equal(ad.status, 201, JSON.stringify(ad.body))
  ids.ad = ad.body.id
  assert.ok(!ad.body.imageWidth)
  assert.ok(!ad.body.imageHeight)
  assert.ok(!ad.body.imageUrl)
})

test('empty strings clear news cover image and job apply url', async () => {
  const news = await api('POST', '/admin/news', {
    body: {
      title: `Omit ${runId} news`,
      slug: `omit-${runId}-news`,
      categoryId: String(ids.category.id),
      categorySlug: ids.category.slug,
      sourceSlug: newsSource,
      sourceUrl: `https://example.test/${runId}/omit`,
      readingTime: 2,
      summary: 'خلاصه',
      body: 'متن خبر برای آزمون رشته خالی.',
      coverImageUrl: '',
      status: 'draft',
      publishedAt: null,
    },
  })
  assert.equal(news.status, 201, JSON.stringify(news.body))
  ids.news = news.body.id
  assert.ok(!news.body.coverImageUrl)

  const job = await api('POST', '/admin/jobs', {
    body: {
      title: `Omit ${runId} job`,
      categorySlug: jobCategory,
      slug: null,
      citySlug: null,
      employmentType: 'full-time',
      companyName: `Omit ${runId}`,
      description: 'شرح شغل برای آزمون رشته خالی.',
      salaryMin: null,
      salaryMax: null,
      salaryPeriod: null,
      contactEmail: `omit-job-${runId}@example.test`,
      applyUrl: '',
      status: 'pending_review',
      publishedAt: null,
      expiresAt: null,
    },
  })
  assert.equal(job.status, 201, JSON.stringify(job.body))
  ids.job = job.body.id
  assert.ok(!job.body.applyUrl)
})

test('patching a creative with a null title falls back to stored values', async () => {
  const untitled = await api('POST', '/admin/ads', {
    body: {
      campaignId: ids.campaign,
      type: 'text-link',
      title: '',
      description: '',
      sponsor: '',
      targetUrl: `https://example.test/${runId}/untitled`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      priority: 0,
      placementCodes: [EMPTY_PLACEMENT],
      isActive: false,
      queue: true,
    },
  })
  assert.equal(untitled.status, 201, JSON.stringify(untitled.body))

  const patched = await api('PATCH', `/admin/ads/${untitled.body.id}`, {
    body: { version: untitled.body.version, priority: 1 },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  // ستون‌ها پیش‌فرض '' دارند؛ «خالی» یعنی falsy در پاسخ پنل.
  assert.ok(!patched.body.title)
  assert.ok(!patched.body.description)
  assert.ok(!patched.body.sponsor)

  await query('UPDATE ad_creatives SET deleted_at = now() WHERE id = $1', [untitled.body.id])
})

test('calendar, search and list survive a creative with a null title', async () => {
  await query('UPDATE ad_creatives SET title = NULL WHERE id = $1', [ids.ad])

  const from = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  const to = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10)
  const calendar = await api('GET', `/admin/placements/calendar?from=${from}&to=${to}`)
  assert.equal(calendar.status, 200, JSON.stringify(calendar.body))

  const search = await api('GET', `/admin/search?q=${encodeURIComponent(`Omit ${runId}`)}`)
  assert.equal(search.status, 200, JSON.stringify(search.body))

  const list = await api('GET', '/admin/ads?limit=100')
  assert.equal(list.status, 200, JSON.stringify(list.body))
  const row = list.body.items.find((item) => String(item.id) === String(ids.ad))
  assert.ok(row, 'the untitled creative must still be listed')
  assert.ok(!row.title)

  await query('UPDATE ad_creatives SET title = $2 WHERE id = $1', [ids.ad, `Omit ${runId} ad`])
})

test('approving a phone-only request creates its advertiser row', async () => {
  const plain = await api('POST', '/api/ad-requests', {
    auth: false,
    body: {
      advertiserName: `Omit ${runId} phone`,
      contactName: 'آزمون',
      contactPhone: '0700765432',
      placementCode: EMPTY_PLACEMENT,
      type: 'text-link',
      title: `Omit ${runId} phone`,
      targetUrl: `https://example.test/${runId}/phone`,
    },
  })
  assert.equal(plain.status, 201, JSON.stringify(plain.body))

  const approved = await api('POST', `/admin/ad-requests/${plain.body.id}/approve`, {
    body: { durationDays: 10 },
  })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))

  const advertiser = await query(
    'SELECT id, contact_email FROM advertisers WHERE name = $1 ORDER BY id DESC LIMIT 1',
    [`Omit ${runId} phone`],
  )
  assert.ok(advertiser.rows[0]?.id, 'an advertiser must be created for a phone-only request')
  assert.equal(advertiser.rows[0].contact_email, null)

  await query('DELETE FROM ad_requests WHERE id = $1', [plain.body.id])
  await query('UPDATE ad_creatives SET deleted_at = now() WHERE campaign_id IN (SELECT id FROM ad_campaigns WHERE advertiser_id = $1)', [advertiser.rows[0].id])
  await query('DELETE FROM ad_campaigns WHERE advertiser_id = $1', [advertiser.rows[0].id])
  await query('DELETE FROM advertisers WHERE id = $1', [advertiser.rows[0].id])
})
