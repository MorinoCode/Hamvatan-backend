import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import sharp from 'sharp'

// دریافت خبر v2: هر ابزار کلید خودش را دارد، خبر «در انتظار بازبینی» ذخیره
// می‌شود و تا تأیید مدیر در سایت دیده نمی‌شود؛ externalId ضدتکرار است و کاور
// به WebP تبدیل و روی فضای ذخیره‌سازی خودمان گذاشته می‌شود.

const runId = randomUUID().slice(0, 8)
const ENV_KEY = `test-env-ingest-${runId}`
process.env.NEWS_INGEST_KEY = ENV_KEY

const { buildApp } = await import('../src/app.js')
const { closePool, query } = await import('../src/db/pool.js')
const { hashIngestKey } = await import('../src/routes/newsIngest.js')
const { setImageDownloaderForTests } = await import('../src/lib/ingestImage.js')

const TOOL_KEY = `hvi_tool_${runId}_${randomUUID()}`
const AUTO_KEY = `hvi_auto_${runId}_${randomUUID()}`
const REVOKED_KEY = `hvi_revoked_${runId}_${randomUUID()}`

let app
let toolClientId
let restoreDownloader
const clientIds = []

async function request(method, url, { body, key = TOOL_KEY } = {}) {
  const response = await app.inject({
    method,
    url,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(key ? { 'x-ingest-key': key } : {}),
    },
    remoteAddress: '203.0.113.130',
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

const ingest = (body, options) => request('POST', '/api/ingest/news', { body, ...options })

function article(overrides = {}) {
  return {
    externalId: `ext-${runId}-${randomUUID().slice(0, 8)}`,
    title: `خبر ابزار ${runId}`,
    categorySlug: 'society',
    sourceSlug: 'svt',
    sourceName: 'SVT Nyheter',
    sourceUrl: `https://example.test/${runId}/${randomUUID().slice(0, 6)}`,
    summary: 'خلاصهٔ خبری که ابزار فرستاده است',
    body: 'پاراگراف اول خبر.\n\nپاراگراف دوم خبر.',
    originalLanguage: 'sv',
    originalTitle: 'Nyhet från verktyget',
    originalPublishedAt: '2026-12-16T07:30:00Z',
    ...overrides,
  }
}

async function insertClient(name, key, { active = true, autoPublish = false } = {}) {
  const { rows } = await query(
    `INSERT INTO news_ingest_clients (name, key_hash, key_prefix, is_active, auto_publish)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [name, hashIngestKey(key), key.slice(0, 10), active, autoPublish],
  )
  clientIds.push(rows[0].id)
  return rows[0].id
}

before(async () => {
  app = await buildApp({ logger: false })
  toolClientId = await insertClient(`ابزار آزمون ${runId}`, TOOL_KEY)
  await insertClient(`ابزار خودکار ${runId}`, AUTO_KEY, { autoPublish: true })
  await insertClient(`ابزار باطل ${runId}`, REVOKED_KEY, { active: false })
  // تصویر آزمون بدون شبکه: یک JPEG واقعی ۲۰۰۰×۱۰۰۰.
  const jpeg = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#004b87' } })
    .jpeg()
    .toBuffer()
  restoreDownloader = setImageDownloaderForTests(async (url) => {
    if (url.includes('broken')) throw new Error('network down')
    if (url.includes('not-image')) return Buffer.from('<html>not an image</html>')
    return jpeg
  })
})

after(async () => {
  restoreDownloader()
  await query('DELETE FROM news_articles WHERE external_id LIKE $1', [`ext-${runId}-%`])
  await query('DELETE FROM news_ingest_clients WHERE id = ANY($1::int[])', [clientIds])
  await app.close()
  await closePool()
})

test('missing, wrong and revoked keys are refused', async () => {
  assert.equal((await ingest(article(), { key: null })).status, 401)
  assert.equal((await ingest(article(), { key: 'wrong-key-wrong-key' })).status, 401)
  assert.equal((await ingest(article(), { key: REVOKED_KEY })).status, 401)
  assert.equal((await request('GET', '/api/ingest/news/x', { key: 'short' })).status, 401)
})

test('an article lands as pending and stays off the public site', async () => {
  const input = article()
  const response = await ingest(input)
  assert.equal(response.status, 202, JSON.stringify(response.body))
  assert.equal(response.body.status, 'pending')
  assert.equal(response.body.created, true)
  assert.equal(response.body.externalId, input.externalId)

  const { rows } = await query(
    `SELECT status, published_at, ingest_client_id, source_name, original_language, original_title,
            original_published_at, reading_time_minutes
       FROM news_articles WHERE id = $1`,
    [response.body.id],
  )
  assert.equal(rows[0].status, 'pending')
  assert.equal(rows[0].published_at, null)
  assert.equal(rows[0].ingest_client_id, toolClientId)
  assert.equal(rows[0].source_name, 'SVT Nyheter')
  assert.equal(rows[0].original_language, 'sv')
  assert.equal(rows[0].original_title, 'Nyhet från verktyget')
  assert.equal(new Date(rows[0].original_published_at).toISOString(), '2026-12-16T07:30:00.000Z')
  assert.equal(rows[0].reading_time_minutes, 1)

  const { rows: visible } = await query('SELECT 1 FROM published_news WHERE id = $1', [response.body.id])
  assert.equal(visible.length, 0)

  const { rows: client } = await query('SELECT last_used_at FROM news_ingest_clients WHERE id = $1', [toolClientId])
  assert.ok(client[0].last_used_at)
})

test('sending the same externalId again returns the first row unchanged', async () => {
  const input = article()
  const first = await ingest(input)
  const second = await ingest({ ...input, title: 'تیتر عوض‌شده در ارسال دوم' })
  assert.equal(second.status, 200)
  assert.equal(second.body.created, false)
  assert.equal(second.body.id, first.body.id)
  const { rows } = await query('SELECT title FROM news_articles WHERE id = $1', [first.body.id])
  assert.equal(rows[0].title, input.title)
})

test('the same externalId from two different tools is two different articles', async () => {
  const input = article()
  const fromTool = await ingest(input)
  const fromEnv = await ingest(input, { key: ENV_KEY })
  assert.equal(fromTool.status, 202)
  assert.equal(fromEnv.status, 202)
  assert.notEqual(fromTool.body.id, fromEnv.body.id)
  const again = await ingest(input, { key: ENV_KEY })
  assert.equal(again.status, 200)
  assert.equal(again.body.id, fromEnv.body.id)
})

test('concurrent retries of one externalId create exactly one row', async () => {
  const input = article()
  const responses = await Promise.all(Array.from({ length: 6 }, () => ingest(input)))
  const created = responses.filter((r) => r.status === 202)
  assert.equal(created.length, 1, JSON.stringify(responses.map((r) => r.status)))
  assert.ok(responses.every((r) => r.status === 202 || r.status === 200))
  const { rows } = await query('SELECT count(*)::int AS n FROM news_articles WHERE external_id = $1', [input.externalId])
  assert.equal(rows[0].n, 1)
})

test('an auto-publish tool goes live at once', async () => {
  const response = await ingest(article(), { key: AUTO_KEY })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  assert.equal(response.body.status, 'published')
  assert.match(response.body.url, /^\/news\/[a-z0-9-]+$/)
  const { rows } = await query('SELECT 1 FROM published_news WHERE id = $1', [response.body.id])
  assert.equal(rows.length, 1)
  const { rows: pushRows } = await query(
    `SELECT channel, trigger_kind, target_url FROM push_events
      WHERE entity_type = 'news' AND entity_id = $1`,
    [response.body.id],
  )
  assert.equal(pushRows.length, 1)
  assert.equal(pushRows[0].channel, 'news')
  assert.equal(pushRows[0].trigger_kind, 'publish')
  assert.equal(pushRows[0].target_url, response.body.url)
  await query(`DELETE FROM push_events WHERE entity_type = 'news' AND entity_id = $1`, [response.body.id])
})

test('the cover is converted to WebP, resized and stored on our side', async () => {
  const response = await ingest(
    article({ coverImageUrl: 'https://cdn.example.test/bild.jpg', imageAlt: 'ساختمان اداره مهاجرت', imageCredit: 'SVT' }),
  )
  assert.equal(response.status, 202, JSON.stringify(response.body))
  assert.equal(response.body.warnings, undefined)
  const { rows } = await query('SELECT cover_image_url, image_alt, image_credit FROM news_articles WHERE id = $1', [
    response.body.id,
  ])
  // بدون R2 در محیط تست، تصویر روی دیسک خودمان می‌نشیند.
  assert.match(rows[0].cover_image_url, /^\/api\/media\/news\/[0-9a-f-]{36}\.webp$/)
  assert.equal(rows[0].image_alt, 'ساختمان اداره مهاجرت')
  assert.equal(rows[0].image_credit, 'SVT')

  const served = await app.inject({ method: 'GET', url: rows[0].cover_image_url })
  assert.equal(served.statusCode, 200)
  assert.equal(served.headers['content-type'], 'image/webp')
  const meta = await sharp(served.rawPayload).metadata()
  assert.equal(meta.format, 'webp')
  assert.equal(meta.width, 1600)
})

test('a cover that cannot be fetched or decoded is dropped with a warning', async () => {
  for (const url of ['https://cdn.example.test/broken.jpg', 'https://cdn.example.test/not-image.jpg']) {
    const response = await ingest(article({ coverImageUrl: url, imageAlt: 'تصویر', imageCredit: 'x' }))
    assert.equal(response.status, 202, JSON.stringify(response.body))
    assert.ok(response.body.warnings?.coverImageUrl)
    const { rows } = await query('SELECT cover_image_url, image_alt, image_credit FROM news_articles WHERE id = $1', [
      response.body.id,
    ])
    assert.deepEqual(rows[0], { cover_image_url: null, image_alt: null, image_credit: null })
  }
})

test('invalid payloads return field errors', async () => {
  const cases = [
    [{ externalId: undefined }, 'externalId'],
    [{ externalId: '   ' }, 'externalId'],
    [{ externalId: 'x'.repeat(201) }, 'externalId'],
    [{ title: 'کوت' }, 'title'],
    [{ summary: '' }, 'summary'],
    [{ body: '' }, 'body'],
    [{ categorySlug: 'Not A Slug' }, 'categorySlug'],
    [{ categorySlug: 'no-such-category' }, 'categorySlug'],
    [{ sourceSlug: 'no-such-source' }, 'sourceSlug'],
    [{ sourceUrl: null }, 'sourceUrl'],
    [{ sourceUrl: 'ftp://example.test/x' }, 'sourceUrl'],
    [{ sourceName: '', sourceSlug: null }, 'sourceName'],
    [{ originalLanguage: 'swedish' }, 'originalLanguage'],
    [{ originalLanguage: undefined }, 'originalLanguage'],
    [{ originalPublishedAt: 'not a date' }, 'originalPublishedAt'],
    [{ readingTime: 0 }, 'readingTime'],
    [{ coverImageUrl: 'javascript:alert(1)', imageAlt: 'x' }, 'coverImageUrl'],
    [{ coverImageUrl: 'https://cdn.example.test/a.jpg', imageAlt: '' }, 'imageAlt'],
  ]
  for (const [overrides, field] of cases) {
    const response = await ingest(article(overrides))
    assert.equal(response.status, 422, `${field}: ${JSON.stringify(response.body)}`)
    assert.ok(response.body.fields?.[field], `${field}: ${JSON.stringify(response.body)}`)
  }
})

test('sourceName may be left out when a known sourceSlug is sent; unknown keys are ignored', async () => {
  const response = await ingest(article({ sourceName: undefined, status: 'published', slug: 'ignored-slug', extra: 1 }))
  assert.equal(response.status, 202, JSON.stringify(response.body))
  const { rows } = await query('SELECT status, slug FROM news_articles WHERE id = $1', [response.body.id])
  assert.equal(rows[0].status, 'pending')
  assert.notEqual(rows[0].slug, 'ignored-slug')
})

test('the status endpoint reports pending, published and rejected articles of the same tool', async () => {
  const input = article()
  const created = await ingest(input)
  const path = `/api/ingest/news/${encodeURIComponent(input.externalId)}`
  const pending = await request('GET', path)
  assert.equal(pending.status, 200)
  assert.equal(pending.body.status, 'pending')
  assert.equal(pending.body.created, false)

  await query(`UPDATE news_articles SET status = 'rejected', review_note = 'منبع نامعتبر' WHERE id = $1`, [
    created.body.id,
  ])
  const rejected = await request('GET', path)
  assert.equal(rejected.body.status, 'rejected')
  assert.equal(rejected.body.rejectReason, 'منبع نامعتبر')

  await query(`UPDATE news_articles SET status = 'published', published_at = now() WHERE id = $1`, [created.body.id])
  const published = await request('GET', path)
  assert.equal(published.body.status, 'published')
  assert.match(published.body.url, /^\/news\//)

  // ابزار دیگر خبر این ابزار را نمی‌بیند.
  assert.equal((await request('GET', path, { key: AUTO_KEY })).status, 404)
  assert.equal((await request('GET', '/api/ingest/news/%20')).status, 404)
})
