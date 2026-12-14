import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { after, before } from 'node:test'

// اسناد دریافت خبر (docs/ingest-*) نباید از پیاده‌سازی جدا بیفتند. این تست:
//  ۱) نمونهٔ مستند را به همان مسیر واقعی POST می‌کند،
//  ۲) هر سقف/کف اعلام‌شده در JSON Schema را روی سرور واقعی می‌سنجد
//     (مقدار مرزی پذیرفته می‌شود، یکی بیشتر/کمتر رد می‌شود)،
//  ۳) enum دسته‌ها را با جدول واقعی news_categories مقایسه می‌کند.
// پس اگر روزی اعتبارسنجی سرور یا سند تغییر کند و دیگری نه، همین‌جا قرمز می‌شود.

const runId = randomUUID().slice(0, 8)
if (!process.env.NEWS_INGEST_KEY) process.env.NEWS_INGEST_KEY = `test-contract-${runId}`

const { buildApp } = await import('../src/app.js')
const { closePool, query } = await import('../src/db/pool.js')

const docsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs')
const schema = JSON.parse(readFileSync(path.join(docsDir, 'ingest-schema.json'), 'utf8'))
const example = JSON.parse(readFileSync(path.join(docsDir, 'ingest-example.json'), 'utf8'))

const INGEST_KEY = process.env.NEWS_INGEST_KEY
const props = schema.properties
const createdIds = []
let app
let ipCounter = 0

// هر درخواست از IP متفاوت تا سقف نرخ ۶۰/دقیقهٔ مسیر، تست مرزی را قطع نکند.
function nextRemoteAddress() {
  ipCounter += 1
  return `203.0.113.${(ipCounter % 200) + 1}`
}

async function post(body, { key = INGEST_KEY } = {}) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/ingest/news',
    headers: {
      'content-type': 'application/json',
      ...(key ? { 'x-ingest-key': key } : {}),
    },
    remoteAddress: nextRemoteAddress(),
    payload: JSON.stringify(body),
  })

  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  if (response.statusCode === 201 && parsed?.id) createdIds.push(parsed.id)
  return { status: response.statusCode, body: parsed }
}

function payload(overrides = {}) {
  return {
    title: `خبر قرارداد دریافت ${runId}`,
    categorySlug: 'migration',
    summary: 'خلاصهٔ آزمون قرارداد دریافت خبر',
    body: 'پاراگراف اول.\n\nپاراگراف دوم.',
    sourceUrl: `https://example.test/ingest-contract/${runId}/${randomUUID().slice(0, 8)}`,
    ...overrides,
  }
}

async function accepted(body) {
  const result = await post(body)
  assert.equal(result.status, 201, JSON.stringify(result.body))
  assert.equal(result.body.created, true)
  return result.body
}

async function rejected(body, field) {
  const result = await post(body)
  assert.equal(result.status, 422, JSON.stringify(result.body))
  assert.equal(result.body.code, 'validation_failed')
  if (field) assert.ok(result.body.fields?.[field], `خطا برای فیلد ${field} برنگشت`)
  return result.body
}

const urlOfLength = (length) => {
  const prefix = 'https://example.test/'
  return prefix + 'a'.repeat(length - prefix.length)
}

before(async () => {
  app = await buildApp({ logger: false })
  // اگر اجرای قبلی نیمه‌کاره مانده و نمونه را ثبت کرده، همان ردیف پاک شود تا
  // ادعای 201 در اجرای تازه معتبر بماند.
  await query('DELETE FROM news_articles WHERE source_url = $1 AND title = $2', [
    example.sourceUrl,
    example.title,
  ])
})

after(async () => {
  if (createdIds.length) {
    await query('DELETE FROM news_articles WHERE id = ANY($1::bigint[])', [createdIds])
  }
  await query('DELETE FROM news_articles WHERE source_url = $1 AND title = $2', [
    example.sourceUrl,
    example.title,
  ])
  await app.close()
  await closePool()
})

test('the documented schema has the documented shape', () => {
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema')
  // zod آبجکت را strict نمی‌گیرد؛ کلید ناشناخته نادیده گرفته می‌شود.
  assert.equal(schema.additionalProperties, true)
  assert.deepEqual([...schema.required].sort(), ['categorySlug', 'title'])

  const publishRule = schema.allOf.find((rule) => rule.else?.required)
  assert.ok(publishRule, 'قاعدهٔ الزام خلاصه/متن برای خبر منتشرشده هست')
  assert.deepEqual([...publishRule.else.required].sort(), ['body', 'summary'])

  const altRule = schema.allOf.find((rule) => rule.then?.required)
  assert.ok(altRule, 'قاعدهٔ الزام alt با کاور هست')
  assert.deepEqual(altRule.then.required, ['imageAlt'])
})

test('the documented example is inside the documented constraints', () => {
  assert.ok(example.title.length >= props.title.minLength)
  assert.ok(example.title.length <= props.title.maxLength)
  assert.ok(props.categorySlug.enum.includes(example.categorySlug))
  assert.ok(example.summary.length <= props.summary.maxLength)
  assert.ok(example.body.length <= props.body.maxLength)
  assert.ok(example.sourceUrl.length <= props.sourceUrl.maxLength)
  assert.ok(new RegExp(props.sourceUrl.pattern).test(example.sourceUrl))
  assert.ok(example.coverImageUrl.length <= props.coverImageUrl.maxLength)
  assert.ok(example.imageAlt.length <= props.imageAlt.maxLength)
  assert.ok(props.status.enum.includes(example.status ?? props.status.default))
})

test('the documented example is accepted, idempotent and publicly readable', async () => {
  const first = await post(example)
  assert.equal(first.status, 201, JSON.stringify(first.body))
  assert.equal(first.body.created, true)
  assert.ok(first.body.id, 'id برگشت')
  assert.equal(first.body.status, 'published')

  // خواندن عمومی: همان چیزی که سایت/فید می‌خوانند.
  const detail = await app.inject({ method: 'GET', url: `/api/news/${first.body.slug}` })
  assert.equal(detail.statusCode, 200, detail.body)
  const item = detail.json()
  assert.equal(item.title, example.title)
  assert.equal(item.excerpt, example.summary)
  assert.deepEqual(item.body, example.body.split(/\n\s*\n/))
  assert.equal(item.sourceUrl, example.sourceUrl)
  assert.equal(item.image, example.coverImageUrl)
  assert.equal(item.imageAlt, example.imageAlt)

  const again = await post(example)
  assert.equal(again.status, 200, JSON.stringify(again.body))
  assert.equal(again.body.created, false)
  assert.equal(again.body.id, first.body.id)
})

test('every documented length limit matches what the server accepts', async () => {
  const cases = [
    {
      field: 'title',
      min: props.title.minLength,
      max: props.title.maxLength,
      value: (n) => 'x'.repeat(n),
      label: 'title',
    },
    {
      field: 'summary',
      max: props.summary.maxLength,
      value: (n) => 's'.repeat(n),
    },
    {
      field: 'body',
      max: props.body.maxLength,
      value: (n) => 'b'.repeat(n),
    },
    {
      field: 'slug',
      max: props.slug.maxLength,
      value: (n) => `${runId}-${'a'.repeat(n)}`.slice(0, n),
    },
    {
      field: 'sourceUrl',
      max: props.sourceUrl.maxLength,
      value: urlOfLength,
    },
    {
      field: 'coverImageUrl',
      max: props.coverImageUrl.maxLength,
      value: urlOfLength,
      extra: { imageAlt: 'تصویر آزمون' },
    },
    {
      field: 'imageAlt',
      max: props.imageAlt.maxLength,
      value: (n) => 'a'.repeat(n),
      extra: { coverImageUrl: 'https://cdn.example.test/cover.jpg' },
    },
  ]

  for (const entry of cases) {
    const atMax = await accepted(
      payload({
        ...(entry.extra ?? {}),
        [entry.field]: entry.value(entry.max),
      }),
    )
    assert.ok(atMax.id, `${entry.field}: مقدار سقف مستند پذیرفته شد`)

    await rejected(
      payload({
        ...(entry.extra ?? {}),
        [entry.field]: entry.value(entry.max + 1),
      }),
      entry.field,
    )

    if (entry.min !== undefined) {
      await accepted(payload({ [entry.field]: entry.value(entry.min) }))
      await rejected(payload({ [entry.field]: entry.value(entry.min - 1) }), entry.field)
    }
  }
})

test('the documented reading-time range matches the server', async () => {
  const rule = props.readingTime.anyOf.find((entry) => entry.type === 'integer')
  await accepted(payload({ readingTime: rule.minimum }))
  await accepted(payload({ readingTime: rule.maximum }))
  await rejected(payload({ readingTime: rule.minimum - 1 }), 'readingTime')
  await rejected(payload({ readingTime: rule.maximum + 1 }), 'readingTime')
})

test('the documented category and status enums match the server and the database', async () => {
  const { rows } = await query(
    'SELECT slug FROM news_categories WHERE is_active ORDER BY sort_order, id',
  )
  assert.deepEqual(
    props.categorySlug.enum,
    rows.map((row) => row.slug),
    'enum دسته‌ها با news_categories یکی است',
  )

  assert.deepEqual(props.status.enum, ['draft', 'published'])
  await accepted(payload({ status: 'draft' }))
  await rejected(payload({ status: 'archived' }), 'status')
  await rejected(payload({ categorySlug: 'nope' }), 'categorySlug')
  await rejected(payload({ sourceSlug: 'unknown-source' }), 'sourceSlug')
})

test('published items need summary and body, drafts do not', async () => {
  await rejected(payload({ summary: '' }), 'summary')
  await rejected(payload({ body: '' }), 'body')

  const draft = await accepted(payload({ status: 'draft', summary: '', body: '' }))
  assert.equal(draft.status, 'draft')
})

test('a cover image requires alt text and unknown keys are ignored', async () => {
  await rejected(
    payload({ coverImageUrl: 'https://cdn.example.test/cover.jpg', imageAlt: '' }),
    'imageAlt',
  )

  const withExtra = await accepted(payload({ extraField: 'ignored' }))
  assert.ok(withExtra.id)
})

test('publishedAt accepts ISO 8601 and rejects unparsable values', async () => {
  await accepted(payload({ publishedAt: '2026-11-25T09:00:00Z' }))
  await rejected(payload({ publishedAt: 'not-a-date' }), 'publishedAt')
})
