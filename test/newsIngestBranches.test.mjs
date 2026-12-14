import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test, { after, before } from 'node:test'

// مسیر دریافت خبر با کلید ثابت. کلید باید پیش از import شدن config ست شود، پس
// app به‌صورت داینامیک بارگذاری می‌شود؛ حالت «بدون کلید» هم در یک پروسهٔ فرزند
// واقعی سنجیده می‌شود تا شاخهٔ ۵۰۳ هم پوشش بگیرد.

const INGEST_KEY = `ingest-key-${randomUUID().slice(0, 8)}`
process.env.NEWS_INGEST_KEY = INGEST_KEY

const { buildApp } = await import('../src/app.js')
const { closePool, query } = await import('../src/db/pool.js')

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `ingest-branch-${runId}@example.test`
const PASSWORD = 'IngestBranchPass123'

let app
let cookie
let newsCategory = null
const createdNews = []

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, key = INGEST_KEY, auth = false } = {}) {
  const response = await app.inject({
    method,
    url,
    headers: {
      origin: ORIGIN,
      ...(key ? { 'x-ingest-key': key } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(auth && cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.150',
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
    remoteAddress: '203.0.113.151',
    payload: { displayName: `Ingest ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  cookie = cookieOf(signup)
  const category = await query('SELECT slug FROM news_categories ORDER BY id LIMIT 1')
  newsCategory = category.rows[0]?.slug ?? null
})

after(async () => {
  for (const id of createdNews) await query('DELETE FROM news_articles WHERE id = $1', [id])
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

function payload(overrides = {}) {
  return {
    title: `Ingest ${runId} خبر آزمون`,
    slug: null,
    categorySlug: newsCategory,
    sourceSlug: null,
    sourceUrl: null,
    summary: 'خلاصه خبر دریافتی از ایجنت.',
    body: 'متن کامل خبر دریافتی از ایجنت برای آزمون شاخه‌ها.',
    readingTime: 2,
    coverImageUrl: null,
    imageAlt: null,
    status: 'draft',
    publishedAt: null,
    ...overrides,
  }
}

test('a wrong or missing key is refused before touching the body', async () => {
  const wrong = await api('POST', '/api/ingest/news', { body: payload(), key: 'wrong-key' })
  assert.equal(wrong.status, 401, JSON.stringify(wrong.body))

  const missing = await api('POST', '/api/ingest/news', { body: payload(), key: null })
  assert.equal(missing.status, 401, JSON.stringify(missing.body))
})

test('a valid key stores a draft news row', async () => {
  const response = await api('POST', '/api/ingest/news', { body: payload() })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  createdNews.push(response.body.id)
  assert.equal(response.body.status, 'draft')
})

test('ingest trims blank optional text and normalises urls', async () => {
  const response = await api('POST', '/api/ingest/news', {
    body: payload({
      title: `  Ingest ${runId} trim  `,
      sourceUrl: '   ',
      coverImageUrl: '',
      summary: '   ',
      body: 'متن خبر با فیلدهای سفید برای آزمون نرمال‌سازی.',
      imageAlt: '   ',
    }),
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  createdNews.push(response.body.id)
  const { rows } = await query('SELECT title, source_url, cover_image_url, summary FROM news_articles WHERE id = $1', [
    response.body.id,
  ])
  assert.equal(rows[0].title, `Ingest ${runId} trim`)
  assert.equal(rows[0].source_url, null)
  assert.equal(rows[0].cover_image_url, null)
  assert.equal(rows[0].summary, null)
})

test('ingest rejects a non-string title, a bad image and a missing alt', async () => {
  const numericTitle = await api('POST', '/api/ingest/news', { body: payload({ title: 12345 }) })
  assert.equal(numericTitle.status, 422, JSON.stringify(numericTitle.body))

  const badImage = await api('POST', '/api/ingest/news', {
    body: payload({ coverImageUrl: 'ftp://example.test/a.png' }),
  })
  assert.equal(badImage.status, 422, JSON.stringify(badImage.body))

  const noAlt = await api('POST', '/api/ingest/news', {
    body: payload({ coverImageUrl: `https://example.test/${runId}.png` }),
  })
  assert.equal(noAlt.status, 422, JSON.stringify(noAlt.body))
  assert.ok(noAlt.body.fields?.imageAlt, JSON.stringify(noAlt.body))
})

test('ingest rejects a duplicate source article and an unknown category', async () => {
  const first = await api('POST', '/api/ingest/news', {
    body: payload({
      title: `Ingest ${runId} source`,
      sourceUrl: `https://example.test/${runId}/source`,
      body: 'متن خبر برای آزمون منبع تکراری.',
    }),
  })
  assert.equal(first.status, 201, JSON.stringify(first.body))
  createdNews.push(first.body.id)

  const duplicate = await api('POST', '/api/ingest/news', {
    body: payload({
      title: `Ingest ${runId} source again`,
      sourceUrl: `https://example.test/${runId}/source`,
      body: 'متن خبر تکراری برای آزمون.',
    }),
  })
  // همان منبع دوباره: پاسخ idempotent با همان ردیف، نه خطا.
  assert.equal(duplicate.status, 200, JSON.stringify(duplicate.body))
  assert.equal(duplicate.body.id, first.body.id)

  const unknownCategory = await api('POST', '/api/ingest/news', {
    body: payload({ categorySlug: `no-such-category-${runId}` }),
  })
  assert.equal(unknownCategory.status, 422, JSON.stringify(unknownCategory.body))
})

test('without a configured key the route is closed with 503', () => {
  const backend = fileURLToPath(new URL('..', import.meta.url))
  const code = `
    const { buildApp } = await import('./src/app.js')
    const app = await buildApp({ logger: false })
    const response = await app.inject({
      method: 'POST',
      url: '/api/ingest/news',
      headers: { 'content-type': 'application/json', 'x-ingest-key': 'anything' },
      remoteAddress: '203.0.113.152',
      payload: { title: 'بدون کلید', categorySlug: 'x' },
    })
    console.log('STATUS=' + response.statusCode)
    await app.close()
  `
  const env = { ...process.env }
  delete env.NEWS_INGEST_KEY
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: backend,
    env,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  const line = result.stdout.trim().split('\n').filter((row) => row.startsWith('STATUS=')).at(-1)
  assert.equal(line, 'STATUS=503', result.stdout)
})

test('an explicit slug already used by another article is refused', async () => {
  const slug = `ingest-dup-${runId}`
  const first = await api('POST', '/api/ingest/news', {
    body: payload({ slug, sourceUrl: `https://example.test/${runId}/dup-a` }),
  })
  assert.equal(first.status, 201, JSON.stringify(first.body))
  createdNews.push(first.body.id)
  assert.equal(first.body.slug, slug)

  const second = await api('POST', '/api/ingest/news', {
    body: payload({
      slug,
      title: `Ingest ${runId} خبر تکراری`,
      sourceUrl: `https://example.test/${runId}/dup-b`,
    }),
  })
  assert.equal(second.status, 422, JSON.stringify(second.body))
  assert.ok(second.body.fields?.slug, JSON.stringify(second.body))
})

test('an ingest without a body field stores an empty text and estimates reading time', async () => {
  const created = await api('POST', '/api/ingest/news', {
    body: payload({ body: undefined, readingTime: undefined, title: `Ingest ${runId} بدون متن` }),
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  createdNews.push(created.body.id)

  const { rows } = await query('SELECT body, reading_time_minutes FROM news_articles WHERE id = $1', [
    created.body.id,
  ])
  assert.equal(rows[0].body, '')
  assert.equal(rows[0].reading_time_minutes, 1)
})
