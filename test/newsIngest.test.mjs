import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'

// ایجنت خبر مسیر POST /api/ingest/news را با کلید ثابت صدا می‌زند. خبر باید
// همان لحظه در API عمومی دیده شود، ارسال دوبارهٔ همان source_url ردیف تکراری
// نسازد و ورودی ناقص با خطای فیلد برگردد.

const runId = randomUUID().slice(0, 8)
// اگر .env محلی کلید دارد همان کافی است؛ در CI هم یک کلید آزمون ساخته می‌شود.
// ست‌کردن env باید پیش از import شدن config انجام شود.
if (!process.env.NEWS_INGEST_KEY) process.env.NEWS_INGEST_KEY = `test-ingest-${runId}`

const { buildApp } = await import('../src/app.js')
const { closePool, query } = await import('../src/db/pool.js')

const INGEST_KEY = process.env.NEWS_INGEST_KEY
const SLUG_PREFIX = `ingest-test-${runId}`
const SOURCE_URL = `https://example.test/${runId}/article`

let app
const createdIds = []

async function request(method, url, { body, key = INGEST_KEY, payload } = {}) {
  const response = await app.inject({
    method,
    url,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(key ? { 'x-ingest-key': key } : {}),
    },
    remoteAddress: '203.0.113.130',
    payload: payload !== undefined ? payload : body !== undefined ? JSON.stringify(body) : undefined,
  })

  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed, headers: response.headers }
}

function ingest(body, options = {}) {
  return request('POST', '/api/ingest/news', { body, ...options })
}

function newsValues(overrides = {}) {
  return {
    title: `خبر ایجنت ${runId}`,
    slug: `${SLUG_PREFIX}-main`,
    categorySlug: 'society',
    sourceSlug: 'svt',
    sourceUrl: SOURCE_URL,
    summary: 'خلاصهٔ خبری که ایجنت فرستاده است',
    body: 'پاراگراف اول خبر.\n\nپاراگراف دوم خبر.',
    coverImageUrl: 'https://cdn.example.test/bild.jpg',
    imageAlt: 'تصویر خبر آزمون',
    status: 'published',
    ...overrides,
  }
}

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  // audit عمداً پاک نمی‌شود تا زنجیرهٔ hash نشکند.
  if (createdIds.length) {
    await query('DELETE FROM news_articles WHERE id = ANY($1::bigint[])', [createdIds])
  }
  await query('DELETE FROM news_articles WHERE slug LIKE $1', [`ingest-test-${runId}%`])
  await query('DELETE FROM news_articles WHERE source_url LIKE $1', [`https://example.test/${runId}%`])
  await app.close()
  await closePool()
})

test('the ingest endpoint rejects missing or wrong keys', async () => {
  const missing = await request('POST', '/api/ingest/news', { body: newsValues(), key: null })
  assert.equal(missing.status, 401)
  assert.equal(missing.body.code, 'unauthorized')

  const wrong = await ingest(newsValues(), { key: 'not-the-key' })
  assert.equal(wrong.status, 401)
  assert.equal(wrong.body.code, 'unauthorized')

  // بدون کلید هم هیچ ردیفی ساخته نشده است.
  const { rows } = await query('SELECT 1 FROM news_articles WHERE slug = $1', [`${SLUG_PREFIX}-main`])
  assert.equal(rows.length, 0)
})

test('a translated article is stored and appears on the public news API', async () => {
  const created = await ingest(newsValues())
  assert.equal(created.status, 201, JSON.stringify(created.body))
  assert.equal(created.body.created, true)
  assert.equal(created.body.slug, `${SLUG_PREFIX}-main`)
  assert.equal(created.body.status, 'published')
  createdIds.push(created.body.id)

  const detail = await request('GET', `/api/news/${SLUG_PREFIX}-main`)
  assert.equal(detail.status, 200, JSON.stringify(detail.body))
  assert.equal(detail.body.title, `خبر ایجنت ${runId}`)
  assert.equal(detail.body.excerpt, 'خلاصهٔ خبری که ایجنت فرستاده است')
  assert.deepEqual(detail.body.body, ['پاراگراف اول خبر.', 'پاراگراف دوم خبر.'])
  assert.equal(detail.body.category, 'society')
  assert.equal(detail.body.source, 'SVT')
  assert.equal(detail.body.sourceUrl, SOURCE_URL)
  assert.equal(detail.body.image, 'https://cdn.example.test/bild.jpg')
  assert.equal(detail.body.imageAlt, 'تصویر خبر آزمون')
  assert.ok(detail.body.readingTime >= 1, 'زمان مطالعه خودکار پر می‌شود')

  const { rows } = await query('SELECT reading_time_minutes, admin_audit_log.id AS audit_id FROM news_articles LEFT JOIN admin_audit_log ON admin_audit_log.entity_id = news_articles.id::text AND admin_audit_log.action = $2 WHERE news_articles.id = $1', [created.body.id, 'news.ingest'])
  assert.equal(rows[0].reading_time_minutes, 1)
  assert.ok(rows[0].audit_id, 'ثبت از ایجنت در تاریخچهٔ تغییرات می‌ماند')
})

test('sending the same source_url again is idempotent', async () => {
  const again = await ingest(newsValues({ title: 'عنوان دوباره' }))
  assert.equal(again.status, 200, JSON.stringify(again.body))
  assert.equal(again.body.created, false)
  assert.equal(again.body.id, createdIds[0])

  const { rows } = await query('SELECT id FROM news_articles WHERE source_url = $1', [SOURCE_URL])
  assert.equal(rows.length, 1, 'ارسال دوباره ردیف تکراری نمی‌سازد')
})

test('incomplete or invalid payloads are rejected with field errors', async () => {
  const noSummary = await ingest(newsValues({ sourceUrl: `${SOURCE_URL}?v=1`, summary: '' }))
  assert.equal(noSummary.status, 422)
  assert.ok(noSummary.body.fields.summary)

  const noAlt = await ingest(
    newsValues({ sourceUrl: `${SOURCE_URL}?v=2`, coverImageUrl: 'https://cdn.example.test/x.jpg', imageAlt: '' }),
  )
  assert.equal(noAlt.status, 422)
  assert.ok(noAlt.body.fields.imageAlt)

  const badCategory = await ingest(newsValues({ sourceUrl: `${SOURCE_URL}?v=3`, categorySlug: 'nope' }))
  assert.equal(badCategory.status, 422)
  assert.ok(badCategory.body.fields.categorySlug)

  const badSource = await ingest(newsValues({ sourceUrl: `${SOURCE_URL}?v=4`, sourceSlug: 'unknown-source' }))
  assert.equal(badSource.status, 422)
  assert.ok(badSource.body.fields.sourceSlug)

  const badUrl = await ingest(newsValues({ sourceUrl: 'ftp://example.test/a', slug: `${SLUG_PREFIX}-bad` }))
  assert.equal(badUrl.status, 422)
  assert.ok(badUrl.body.fields.sourceUrl)

  const { rows } = await query('SELECT 1 FROM news_articles WHERE source_url LIKE $1', [`${SOURCE_URL}?v=%`])
  assert.equal(rows.length, 0, 'درخواست نامعتبر ردیفی نمی‌سازد')
})

test('two concurrent retries of the same source_url produce one row', async () => {
  const body = newsValues({
    slug: `${SLUG_PREFIX}-race`,
    sourceUrl: `${SOURCE_URL}?race=1`,
  })
  const [first, second] = await Promise.all([ingest(body), ingest(body)])
  assert.deepEqual([first.status, second.status].sort(), [200, 201])
  const id = first.status === 201 ? first.body.id : second.body.id
  createdIds.push(id)
  const { rows } = await query('SELECT count(*)::int AS n FROM news_articles WHERE source_url = $1', [
    body.sourceUrl,
  ])
  assert.equal(rows[0].n, 1)
})

test('an unexpected insert failure is rethrown as a server error', async () => {
  await query(
    `CREATE OR REPLACE FUNCTION fault_news_insert() RETURNS trigger AS $$
       BEGIN RAISE EXCEPTION 'forced failure'; END;
     $$ LANGUAGE plpgsql`,
  )
  await query(
    'CREATE TRIGGER fault_news_insert BEFORE INSERT ON news_articles FOR EACH ROW EXECUTE FUNCTION fault_news_insert()',
  )
  try {
    const response = await ingest(
      newsValues({ slug: `${SLUG_PREFIX}-boom`, sourceUrl: `${SOURCE_URL}?boom=1` }),
    )
    assert.equal(response.status, 500, response.body)
  } finally {
    await query('DROP TRIGGER IF EXISTS fault_news_insert ON news_articles')
    await query('DROP FUNCTION IF EXISTS fault_news_insert()')
  }
})

test('a second request that reaches the transaction finds the committed source_url', async () => {
  await query(
    `CREATE OR REPLACE FUNCTION slow_news_insert() RETURNS trigger AS $$
       BEGIN PERFORM pg_sleep(0.4); RETURN NEW; END;
     $$ LANGUAGE plpgsql`,
  )
  await query(
    'CREATE TRIGGER slow_news_insert BEFORE INSERT ON news_articles FOR EACH ROW EXECUTE FUNCTION slow_news_insert()',
  )
  const body = newsValues({
    slug: `${SLUG_PREFIX}-slow`,
    sourceUrl: `${SOURCE_URL}?slow=1`,
  })
  try {
    const [first, second] = await Promise.all([ingest(body), ingest(body)])
    assert.deepEqual([first.status, second.status].sort(), [200, 201])
    const created = first.status === 201 ? first : second
    createdIds.push(created.body.id)
    const { rows } = await query('SELECT count(*)::int AS n FROM news_articles WHERE source_url = $1', [
      body.sourceUrl,
    ])
    assert.equal(rows[0].n, 1)
  } finally {
    await query('DROP TRIGGER IF EXISTS slow_news_insert ON news_articles')
    await query('DROP FUNCTION IF EXISTS slow_news_insert()')
  }
})

test('many retries of the same source_url all resolve without duplicate rows', async () => {
  const body = newsValues({
    slug: `${SLUG_PREFIX}-storm`,
    sourceUrl: `${SOURCE_URL}?storm=1`,
  })
  const responses = await Promise.all(Array.from({ length: 10 }, () => ingest(body)))
  const statuses = responses.map((response) => response.status).sort()
  assert.equal(statuses.filter((status) => status === 201).length, 1)
  assert.ok(statuses.every((status) => [200, 201, 422].includes(status)), JSON.stringify(statuses))
  assert.ok(!statuses.includes(500), JSON.stringify(statuses))
  const created = responses.find((response) => response.status === 201)
  createdIds.push(created.body.id)
  const { rows } = await query('SELECT count(*)::int AS n FROM news_articles WHERE source_url = $1', [
    body.sourceUrl,
  ])
  assert.equal(rows[0].n, 1)
})

test('concurrent conflicting slugs surface as a field error, not a 500', async () => {
  const slug = `${SLUG_PREFIX}-conflict`
  const [first, second] = await Promise.all([
    ingest(newsValues({ slug, sourceUrl: `${SOURCE_URL}?conflict=1` })),
    ingest(newsValues({ slug, sourceUrl: `${SOURCE_URL}?conflict=2` })),
  ])
  const statuses = [first.status, second.status].sort()
  assert.deepEqual(statuses, [201, 422])
  const created = first.status === 201 ? first : second
  createdIds.push(created.body.id)
  const failed = first.status === 422 ? first : second
  assert.ok(failed.body.fields.slug)
})

test('a unique violation inside the ingest transaction becomes a field error', async () => {
  await query(
    `CREATE OR REPLACE FUNCTION fault_news_insert() RETURNS trigger AS $$
       BEGIN RAISE EXCEPTION 'forced duplicate' USING ERRCODE = '23505'; END;
     $$ LANGUAGE plpgsql`,
  )
  await query(
    'CREATE TRIGGER fault_news_insert BEFORE INSERT ON news_articles FOR EACH ROW EXECUTE FUNCTION fault_news_insert()',
  )
  try {
    const response = await ingest(
      newsValues({
        slug: `${SLUG_PREFIX}-fault`,
        sourceUrl: `${SOURCE_URL}?fault=1`,
        title: `خطای ایندکس ${runId}`,
      }),
    )
    assert.equal(response.status, 422)
    assert.equal(response.body.code, 'validation_failed')
    assert.ok(response.body.fields.slug)
  } finally {
    await query('DROP TRIGGER IF EXISTS fault_news_insert ON news_articles')
    await query('DROP FUNCTION IF EXISTS fault_news_insert()')
  }
})

test('a Persian title without a slug gets a valid generated slug', async () => {
  const created = await ingest(
    newsValues({
      title: `خبر بدون اسلاگ ${runId}`,
      slug: null,
      sourceUrl: `${SOURCE_URL}?generated=1`,
    }),
  )
  assert.equal(created.status, 201, JSON.stringify(created.body))
  createdIds.push(created.body.id)
  assert.match(created.body.slug, /^[a-z0-9]+(-[a-z0-9]+)*$/)
})

test('a draft sent by the agent stays hidden from the site', async () => {
  const draft = await ingest(
    newsValues({
      slug: `${SLUG_PREFIX}-draft`,
      sourceUrl: `${SOURCE_URL}?draft=1`,
      status: 'draft',
    }),
  )
  assert.equal(draft.status, 201, JSON.stringify(draft.body))
  createdIds.push(draft.body.id)
  assert.equal(draft.body.status, 'draft')

  const publicDetail = await request('GET', `/api/news/${SLUG_PREFIX}-draft`)
  assert.equal(publicDetail.status, 404)
})
