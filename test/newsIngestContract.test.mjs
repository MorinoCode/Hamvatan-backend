import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { after, before } from 'node:test'
import sharp from 'sharp'

// اسناد دریافت خبر (docs/ingest-*) نباید از پیاده‌سازی جدا بیفتند. این تست:
//  ۱) نمونهٔ مستند را به همان مسیر واقعی POST می‌کند،
//  ۲) هر سقف/کف اعلام‌شده در JSON Schema را روی سرور واقعی می‌سنجد
//     (مقدار مرزی پذیرفته می‌شود، یکی بیشتر/کمتر رد می‌شود)،
//  ۳) فیلدهای الزامی و enum دسته‌ها را با سرور و جدول واقعی مقایسه می‌کند.
// پس اگر روزی اعتبارسنجی سرور یا سند تغییر کند و دیگری نه، همین‌جا قرمز می‌شود.

const runId = randomUUID().slice(0, 8)
process.env.NEWS_INGEST_KEY = `test-contract-${runId}`

const { buildApp } = await import('../src/app.js')
const { closePool, query } = await import('../src/db/pool.js')
const { setImageDownloaderForTests } = await import('../src/lib/ingestImage.js')

const docsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs')
const schema = JSON.parse(readFileSync(path.join(docsDir, 'ingest-schema.json'), 'utf8'))
const example = JSON.parse(readFileSync(path.join(docsDir, 'ingest-example.json'), 'utf8'))

const INGEST_KEY = process.env.NEWS_INGEST_KEY
const props = schema.properties
let app
let ipCounter = 0
let restoreDownloader

// هر درخواست از IP متفاوت تا سقف نرخ ۶۰/دقیقهٔ مسیر، تست مرزی را قطع نکند.
function nextRemoteAddress() {
  ipCounter += 1
  return `203.0.113.${(ipCounter % 200) + 1}`
}

async function post(body) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/ingest/news',
    headers: { 'content-type': 'application/json', 'x-ingest-key': INGEST_KEY },
    remoteAddress: nextRemoteAddress(),
    payload: JSON.stringify(body),
  })
  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed }
}

function payload(overrides = {}) {
  return {
    externalId: `contract-${runId}-${randomUUID().slice(0, 8)}`,
    title: `خبر قرارداد دریافت ${runId}`,
    categorySlug: 'migration',
    sourceName: 'Sveriges Radio',
    summary: 'خلاصهٔ آزمون قرارداد دریافت خبر',
    body: 'پاراگراف اول.\n\nپاراگراف دوم.',
    sourceUrl: `https://example.test/ingest-contract/${runId}`,
    originalLanguage: 'sv',
    ...overrides,
  }
}

async function accepted(body) {
  const result = await post(body)
  assert.equal(result.status, 202, JSON.stringify(result.body))
  assert.equal(result.body.created, true)
  return result.body
}

async function rejected(body, field) {
  const result = await post(body)
  assert.equal(result.status, 422, JSON.stringify(result.body))
  assert.equal(result.body.code, 'validation_failed')
  if (field) assert.ok(result.body.fields?.[field], `خطا برای فیلد ${field} برنگشت: ${JSON.stringify(result.body)}`)
  return result.body
}

const urlOfLength = (length) => {
  const prefix = 'https://example.test/'
  return prefix + 'a'.repeat(length - prefix.length)
}

before(async () => {
  app = await buildApp({ logger: false })
  const jpeg = await sharp({ create: { width: 1200, height: 675, channels: 3, background: '#004b87' } })
    .jpeg()
    .toBuffer()
  restoreDownloader = setImageDownloaderForTests(async () => jpeg)
})

after(async () => {
  restoreDownloader()
  await query('DELETE FROM news_articles WHERE external_id LIKE $1 OR external_id = $2', [
    `contract-${runId}-%`,
    example.externalId,
  ])
  await app.close()
  await closePool()
})

test('the documented schema has the documented shape', () => {
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema')
  // zod آبجکت را strict نمی‌گیرد؛ کلید ناشناخته نادیده گرفته می‌شود.
  assert.equal(schema.additionalProperties, true)
  assert.deepEqual(
    [...schema.required].sort(),
    ['body', 'categorySlug', 'externalId', 'originalLanguage', 'sourceUrl', 'summary', 'title'],
  )
  const sourceRule = schema.allOf.find((rule) => rule.anyOf)
  assert.deepEqual(
    sourceRule.anyOf.map((entry) => entry.required[0]),
    ['sourceName', 'sourceSlug'],
  )
  const altRule = schema.allOf.find((rule) => rule.then?.required)
  assert.deepEqual(altRule.then.required, ['imageAlt'])
})

test('every documented required field is required by the server', async () => {
  for (const field of schema.required) {
    const body = payload()
    delete body[field]
    await rejected(body, field)
  }
  const noSource = payload()
  delete noSource.sourceName
  await rejected(noSource, 'sourceName')
  await accepted({ ...noSource, sourceSlug: 'svt' })
})

test('the documented example is accepted as pending and is idempotent', async () => {
  await query('DELETE FROM news_articles WHERE external_id = $1', [example.externalId])
  for (const key of Object.keys(example)) assert.ok(props[key], `فیلد نمونه «${key}» در schema هست`)

  const first = await post(example)
  assert.equal(first.status, 202, JSON.stringify(first.body))
  assert.equal(first.body.status, 'pending')
  assert.equal(first.body.externalId, example.externalId)
  assert.equal(first.body.warnings, undefined)

  const again = await post(example)
  assert.equal(again.status, 200, JSON.stringify(again.body))
  assert.equal(again.body.created, false)
  assert.equal(again.body.id, first.body.id)
})

test('every documented length limit matches what the server accepts', async () => {
  const cases = [
    { field: 'externalId', min: props.externalId.minLength, max: props.externalId.maxLength, value: (n) => `contract-${runId}-${'e'.repeat(n)}`.slice(0, n) },
    { field: 'title', min: props.title.minLength, max: props.title.maxLength, value: (n) => 'x'.repeat(n) },
    { field: 'summary', min: props.summary.minLength, max: props.summary.maxLength, value: (n) => 's'.repeat(n) },
    { field: 'body', min: props.body.minLength, max: props.body.maxLength, value: (n) => 'b'.repeat(n) },
    { field: 'sourceUrl', max: props.sourceUrl.maxLength, value: urlOfLength },
    { field: 'sourceName', max: props.sourceName.maxLength, value: (n) => 'n'.repeat(n) },
    { field: 'originalTitle', max: props.originalTitle.maxLength, value: (n) => 't'.repeat(n) },
    { field: 'coverImageUrl', max: props.coverImageUrl.maxLength, value: urlOfLength, extra: { imageAlt: 'تصویر' } },
    { field: 'imageAlt', max: props.imageAlt.maxLength, value: (n) => 'a'.repeat(n), extra: { coverImageUrl: 'https://cdn.example.test/c.jpg' } },
    { field: 'imageCredit', max: props.imageCredit.maxLength, value: (n) => 'c'.repeat(n) },
  ]

  for (const entry of cases) {
    // externalId خودش در مقدار ساخته می‌شود؛ بقیه externalId تازه می‌گیرند.
    const fresh = () => (entry.field === 'externalId' ? {} : { externalId: `contract-${runId}-${randomUUID()}` })
    await accepted(payload({ ...(entry.extra ?? {}), ...fresh(), [entry.field]: entry.value(entry.max) }))
    await rejected(payload({ ...(entry.extra ?? {}), ...fresh(), [entry.field]: entry.value(entry.max + 1) }), entry.field)
    if (entry.min !== undefined && entry.min > 0 && entry.field !== 'externalId') {
      await accepted(payload({ [entry.field]: entry.value(entry.min) }))
      await rejected(payload({ [entry.field]: entry.value(entry.min - 1) }), entry.field)
    }
  }
})

test('the documented reading-time range and language code match the server', async () => {
  const rule = props.readingTime.anyOf.find((entry) => entry.type === 'integer')
  await accepted(payload({ readingTime: rule.minimum }))
  await accepted(payload({ readingTime: rule.maximum }))
  await rejected(payload({ readingTime: rule.minimum - 1 }), 'readingTime')
  await rejected(payload({ readingTime: rule.maximum + 1 }), 'readingTime')

  const language = new RegExp(props.originalLanguage.pattern)
  for (const code of ['sv', 'EN']) {
    assert.ok(language.test(code))
    await accepted(payload({ originalLanguage: code }))
  }
  for (const code of ['swe', 's', '12']) {
    assert.equal(language.test(code), false)
    await rejected(payload({ originalLanguage: code }), 'originalLanguage')
  }
})

test('the documented category enum matches the database and unknown slugs are refused', async () => {
  const { rows } = await query('SELECT slug FROM news_categories WHERE is_active ORDER BY sort_order, id')
  assert.deepEqual(props.categorySlug.enum, rows.map((row) => row.slug))
  await rejected(payload({ categorySlug: 'nope' }), 'categorySlug')
  await rejected(payload({ sourceSlug: 'unknown-source' }), 'sourceSlug')
})

test('a cover image requires alt text; dates must parse; unknown keys are ignored', async () => {
  await rejected(payload({ coverImageUrl: 'https://cdn.example.test/cover.jpg', imageAlt: '' }), 'imageAlt')
  await accepted(payload({ originalPublishedAt: '2026-11-25T09:00:00Z' }))
  await rejected(payload({ originalPublishedAt: 'not-a-date' }), 'originalPublishedAt')
  const withExtra = await accepted(payload({ extraField: 'ignored', status: 'published' }))
  assert.equal(withExtra.status, 'pending')
})
