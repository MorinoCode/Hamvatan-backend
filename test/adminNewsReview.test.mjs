import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// صف بازبینی خبرهای خودکار و کلید ابزارها در پنل: فقط admin؛ تأیید خبر را
// منتشر می‌کند، رد با دلیل ثبت می‌شود و ابزار همان دلیل را می‌بیند. ساخت کلید
// تأیید دوبارهٔ هویت می‌خواهد و کلید خام فقط یک بار برمی‌گردد.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `review-admin-${runId}@example.test`
const MODERATOR_EMAIL = `review-mod-${runId}@example.test`
const PASSWORD = 'ReviewAdmin123'

let app
let adminCookie
let moderatorCookie
const clientIds = []

async function api(method, url, { body, cookie = adminCookie, headers = {} } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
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
  return { status: response.statusCode, body: parsed }
}

async function signup(email, role) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.161',
    payload: { displayName: `بازبین ${role}`, email, password: PASSWORD },
  })
  assert.equal(response.statusCode, 201, response.body)
  await query('UPDATE users SET role = $1 WHERE email = $2', [role, email])
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function pendingArticle(overrides = {}) {
  const values = {
    title: `خبر صف ${runId}`,
    summary: 'خلاصهٔ صف بازبینی',
    body: 'متن صف بازبینی.',
    cover: null,
    alt: null,
    status: 'pending',
    ...overrides,
  }
  const { rows } = await query(
    `INSERT INTO news_articles
       (slug, category_id, title, summary, body, status, cover_image_url, image_alt,
        external_id, source_name, original_language, original_title, source_url)
     VALUES ($1, (SELECT id FROM news_categories WHERE slug = 'society'), $2, $3, $4, $5, $6, $7,
             $8, 'SVT Nyheter', 'sv', 'Originalrubrik', 'https://example.test/review')
     RETURNING id`,
    [
      `review-${runId}-${randomUUID().slice(0, 8)}`,
      values.title,
      values.summary,
      values.body,
      values.status,
      values.cover,
      values.alt,
      `review-${runId}-${randomUUID().slice(0, 8)}`,
    ],
  )
  return String(rows[0].id)
}

async function grantStepUp(email) {
  await query(
    `UPDATE user_sessions SET step_up_until = now() + interval '10 minutes'
      WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
    [email],
  )
}

before(async () => {
  app = await buildApp({ logger: false })
  adminCookie = await signup(ADMIN_EMAIL, 'admin')
  moderatorCookie = await signup(MODERATOR_EMAIL, 'moderator')
})

after(async () => {
  await query('DELETE FROM news_articles WHERE slug LIKE $1 OR external_id LIKE $2', [
    `review-${runId}-%`,
    `review-${runId}-%`,
  ])
  await query('DELETE FROM news_ingest_clients WHERE id = ANY($1::int[])', [clientIds])
  await query('DELETE FROM users WHERE email = ANY($1)', [[ADMIN_EMAIL, MODERATOR_EMAIL]])
  await app.close()
  await closePool()
})

test('moderators cannot review news or manage ingest keys', async () => {
  const id = await pendingArticle()
  assert.equal((await api('POST', `/admin/news/${id}/approve`, { cookie: moderatorCookie })).status, 403)
  assert.equal((await api('GET', '/admin/ingest-clients', { cookie: moderatorCookie })).status, 403)
})

test('the pending queue lists ingest details and the dashboard counts it', async () => {
  const id = await pendingArticle()
  const list = await api('GET', '/admin/news?status=pending&limit=100')
  assert.equal(list.status, 200, JSON.stringify(list.body))
  const item = list.body.items.find((row) => row.id === id)
  assert.ok(item)
  assert.equal(item.status, 'pending')
  assert.equal(item.ingest.sourceName, 'SVT Nyheter')
  assert.equal(item.ingest.originalLanguage, 'sv')
  assert.equal(item.ingest.originalTitle, 'Originalrubrik')
  assert.equal(item.reviewNote, null)

  const stats = await api('GET', '/admin/stats')
  assert.equal(stats.status, 200)
  assert.ok(stats.body.attention.pendingNews >= 1)
})

test('approving publishes the article on the site', async () => {
  const id = await pendingArticle()
  const approved = await api('POST', `/admin/news/${id}/approve`)
  assert.equal(approved.status, 200, JSON.stringify(approved.body))
  assert.equal(approved.body.status, 'published')
  assert.ok(approved.body.publishedAt)
  assert.ok(approved.body.reviewedAt)
  const { rows } = await query('SELECT 1 FROM published_news WHERE id = $1', [id])
  assert.equal(rows.length, 1)

  const again = await api('POST', `/admin/news/${id}/approve`)
  assert.equal(again.status, 409)
})

test('approval needs a complete article', async () => {
  const noAlt = await pendingArticle({ cover: 'https://media.example/news/x.webp', alt: null })
  const missingAlt = await api('POST', `/admin/news/${noAlt}/approve`)
  assert.equal(missingAlt.status, 422)
  assert.ok(missingAlt.body.fields.imageAlt)

  const noSummary = await pendingArticle({ summary: null })
  const missingSummary = await api('POST', `/admin/news/${noSummary}/approve`)
  assert.equal(missingSummary.status, 422)
  assert.ok(missingSummary.body.fields.summary)

  assert.equal((await api('POST', '/admin/news/abc/approve')).status, 404)
  assert.equal((await api('POST', '/admin/news/999999999/approve')).status, 404)
})

test('rejecting needs a reason and can later be reversed by approving', async () => {
  const id = await pendingArticle()
  const noReason = await api('POST', `/admin/news/${id}/reject`, { body: { reason: ' ' } })
  assert.equal(noReason.status, 422)
  assert.ok(noReason.body.fields.reason)

  const rejected = await api('POST', `/admin/news/${id}/reject`, { body: { reason: 'ترجمه ناقص است' } })
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body))
  assert.equal(rejected.body.status, 'rejected')
  assert.equal(rejected.body.reviewNote, 'ترجمه ناقص است')

  const twice = await api('POST', `/admin/news/${id}/reject`, { body: { reason: 'دوباره' } })
  assert.equal(twice.status, 409)

  const approved = await api('POST', `/admin/news/${id}/approve`)
  assert.equal(approved.status, 200)
  assert.equal(approved.body.reviewNote, null)
})

test('a status change between load and update is reported as a conflict', async () => {
  const id = await pendingArticle()
  await query(
    `CREATE OR REPLACE FUNCTION review_race() RETURNS trigger AS $$
       BEGIN RETURN NULL; END;
     $$ LANGUAGE plpgsql`,
  )
  await query(
    `CREATE TRIGGER review_race BEFORE UPDATE ON news_articles FOR EACH ROW
       WHEN (OLD.slug LIKE 'review-${runId}-%') EXECUTE FUNCTION review_race()`,
  )
  try {
    assert.equal((await api('POST', `/admin/news/${id}/approve`)).status, 409)
    assert.equal((await api('POST', `/admin/news/${id}/reject`, { body: { reason: 'دلیل آزمون' } })).status, 409)
  } finally {
    await query('DROP TRIGGER IF EXISTS review_race ON news_articles')
    await query('DROP FUNCTION IF EXISTS review_race()')
  }
})

test('ingest keys: step-up to create, key shown once and usable, then revoked for good', async () => {
  const blocked = await api('POST', '/admin/ingest-clients', { body: { name: `ابزار ${runId}` } })
  assert.equal(blocked.status, 403)
  assert.equal(blocked.body.code, 'step_up_required')

  await grantStepUp(ADMIN_EMAIL)
  const invalid = await api('POST', '/admin/ingest-clients', { body: { name: 'x' } })
  assert.equal(invalid.status, 422)

  const created = await api('POST', '/admin/ingest-clients', { body: { name: `ابزار ${runId}` } })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  clientIds.push(Number(created.body.client.id))
  const { key, client } = created.body
  assert.match(key, /^hvi_[A-Za-z0-9_-]{43}$/)
  assert.equal(client.keyPrefix, key.slice(0, 10))
  assert.equal(client.isActive, true)
  assert.equal(client.autoPublish, false)
  assert.equal(client.pendingCount, 0)

  const { rows } = await query('SELECT key_hash FROM news_ingest_clients WHERE id = $1', [client.id])
  assert.notEqual(rows[0].key_hash, key)

  const sent = await app.inject({
    method: 'POST',
    url: '/api/ingest/news',
    headers: { 'content-type': 'application/json', 'x-ingest-key': key },
    remoteAddress: '203.0.113.162',
    payload: {
      externalId: `review-${runId}-via-key`,
      title: `خبر با کلید تازه ${runId}`,
      categorySlug: 'society',
      sourceName: 'Aftonbladet',
      sourceUrl: 'https://example.test/review/key',
      summary: 'خلاصه',
      body: 'متن',
      originalLanguage: 'sv',
    },
  })
  assert.equal(sent.statusCode, 202, sent.body)

  const list = await api('GET', '/admin/ingest-clients')
  const listed = list.body.items.find((row) => row.id === client.id)
  assert.equal(listed.pendingCount, 1)
  assert.equal(listed.totalCount, 1)
  assert.ok(listed.lastUsedAt)
  assert.equal(JSON.stringify(list.body).includes(key), false)

  const renamed = await api('PATCH', `/admin/ingest-clients/${client.id}`, {
    body: { name: `ابزار تغییرنام ${runId}`, autoPublish: true },
  })
  assert.equal(renamed.status, 200)
  assert.equal(renamed.body.autoPublish, true)

  const revoked = await api('PATCH', `/admin/ingest-clients/${client.id}`, { body: { isActive: false } })
  assert.equal(revoked.status, 200)
  assert.equal(revoked.body.isActive, false)
  assert.ok(revoked.body.revokedAt)

  const reactivate = await api('PATCH', `/admin/ingest-clients/${client.id}`, { body: { isActive: true } })
  assert.equal(reactivate.status, 422)

  const refused = await app.inject({
    method: 'GET',
    url: `/api/ingest/news/review-${runId}-via-key`,
    headers: { 'x-ingest-key': key },
    remoteAddress: '203.0.113.162',
  })
  assert.equal(refused.statusCode, 401)

  assert.equal((await api('PATCH', '/admin/ingest-clients/999999', { body: { name: 'نام آزمون' } })).status, 404)
})
