import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test, { after, before } from 'node:test'

// شاخه‌های کناری دریافت خبر v2: مسیر بستهٔ بدون کلید (۵۰۳)، انتشار خودکار
// کلید env، خطای غیرمنتظرهٔ درج، برخورد اسلاگ و خطای ذخیرهٔ تصویر.

const runId = randomUUID().slice(0, 8)
const ENV_KEY = `ingest-branch-key-${runId}`
process.env.NEWS_INGEST_KEY = ENV_KEY

const { buildApp } = await import('../src/app.js')
const { closePool, query } = await import('../src/db/pool.js')
const { config } = await import('../src/config.js')
const { setImageDownloaderForTests, CoverImageError } = await import('../src/lib/ingestImage.js')

let app

function article(overrides = {}) {
  return {
    externalId: `ext-${runId}-${randomUUID().slice(0, 8)}`,
    title: `خبر شاخه ${runId}`,
    categorySlug: 'economy',
    sourceName: 'Dagens Nyheter',
    sourceUrl: `https://example.test/branch/${runId}/${randomUUID().slice(0, 6)}`,
    summary: 'خلاصهٔ آزمون شاخه‌ها',
    body: 'متن آزمون.',
    originalLanguage: 'en',
    readingTime: '4',
    ...overrides,
  }
}

async function ingest(body) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/ingest/news',
    headers: { 'content-type': 'application/json', 'x-ingest-key': ENV_KEY },
    remoteAddress: '203.0.113.150',
    payload: JSON.stringify(body),
  })
  return { status: response.statusCode, body: response.json() }
}

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await query('DELETE FROM news_articles WHERE external_id LIKE $1', [`ext-${runId}-%`])
  await app.close()
  await closePool()
})

test('the env key with auto-publish turned on publishes at once', async () => {
  config.ingest.envAutoPublish = true
  try {
    const response = await ingest(article())
    assert.equal(response.status, 201, JSON.stringify(response.body))
    assert.equal(response.body.status, 'published')
    const { rows } = await query('SELECT reading_time_minutes, ingest_client_id FROM news_articles WHERE id = $1', [
      response.body.id,
    ])
    assert.equal(rows[0].reading_time_minutes, 4)
    assert.equal(rows[0].ingest_client_id, null)
  } finally {
    config.ingest.envAutoPublish = false
  }
})

test('a storage failure is reported as a cover warning, not a failed article', async () => {
  const restore = setImageDownloaderForTests(async () => {
    throw new CoverImageError('blocked_address', 'نشانی تصویر به شبکهٔ داخلی اشاره می‌کند')
  })
  try {
    const response = await ingest(article({ coverImageUrl: 'https://10.0.0.1/x.jpg', imageAlt: 'x' }))
    assert.equal(response.status, 202)
    assert.equal(response.body.warnings.coverImageUrl, 'نشانی تصویر به شبکهٔ داخلی اشاره می‌کند')
  } finally {
    restore()
  }
})

test('an unexpected insert failure is a server error and leaves no row', async () => {
  await query(
    `CREATE OR REPLACE FUNCTION fault_news_insert() RETURNS trigger AS $$
       BEGIN RAISE EXCEPTION 'forced failure'; END;
     $$ LANGUAGE plpgsql`,
  )
  await query(
    'CREATE TRIGGER fault_news_insert BEFORE INSERT ON news_articles FOR EACH ROW EXECUTE FUNCTION fault_news_insert()',
  )
  const input = article()
  try {
    const response = await ingest(input)
    assert.equal(response.status, 500)
  } finally {
    await query('DROP TRIGGER IF EXISTS fault_news_insert ON news_articles')
    await query('DROP FUNCTION IF EXISTS fault_news_insert()')
  }
  const { rows } = await query('SELECT 1 FROM news_articles WHERE external_id = $1', [input.externalId])
  assert.equal(rows.length, 0)
})

test('a unique violation inside the transaction becomes a retryable 409', async () => {
  await query(
    `CREATE OR REPLACE FUNCTION dup_news_insert() RETURNS trigger AS $$
       BEGIN RAISE unique_violation USING MESSAGE = 'forced duplicate'; END;
     $$ LANGUAGE plpgsql`,
  )
  await query(
    'CREATE TRIGGER dup_news_insert BEFORE INSERT ON news_articles FOR EACH ROW EXECUTE FUNCTION dup_news_insert()',
  )
  try {
    const response = await ingest(article())
    assert.equal(response.status, 409, JSON.stringify(response.body))
    assert.equal(response.body.code, 'conflict')
  } finally {
    await query('DROP TRIGGER IF EXISTS dup_news_insert ON news_articles')
    await query('DROP FUNCTION IF EXISTS dup_news_insert()')
  }
})

test('a retry that reaches the transaction after the first commit gets the committed row', async () => {
  await query(
    `CREATE OR REPLACE FUNCTION slow_news_insert() RETURNS trigger AS $$
       BEGIN PERFORM pg_sleep(0.4); RETURN NEW; END;
     $$ LANGUAGE plpgsql`,
  )
  await query(
    'CREATE TRIGGER slow_news_insert BEFORE INSERT ON news_articles FOR EACH ROW EXECUTE FUNCTION slow_news_insert()',
  )
  const input = article()
  try {
    const [first, second] = await Promise.all([ingest(input), ingest(input)])
    const statuses = [first.status, second.status].sort()
    assert.deepEqual(statuses, [200, 202])
    assert.equal(first.body.id, second.body.id)
  } finally {
    await query('DROP TRIGGER IF EXISTS slow_news_insert ON news_articles')
    await query('DROP FUNCTION IF EXISTS slow_news_insert()')
  }
})

test('without any key on the server the route is closed with 503', async () => {
  const { rows } = await query('SELECT count(*)::int AS n FROM news_ingest_clients')
  // آزمون فقط وقتی معنا دارد که هیچ ابزاری در دیتابیس آزمون نمانده باشد.
  if (rows[0].n > 0) return

  const backend = fileURLToPath(new URL('..', import.meta.url))
  const code = `
    const { buildApp } = await import('./src/app.js')
    const app = await buildApp({ logger: false })
    const response = await app.inject({
      method: 'POST',
      url: '/api/ingest/news',
      headers: { 'content-type': 'application/json', 'x-ingest-key': 'anything-anything' },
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
