import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// جست‌وجوی مرتبط: تطبیق پیشوندی (کلمهٔ نیمه‌کاره)، ترتیب بر اساس امتیاز ارتباط
// (نه فقط تازگی)، جست‌وجو در اخبار/کسب‌وکارها، و «آگهی‌های مشابه» در جزئیات.
// همهٔ ردیف‌ها در دسته‌های اختصاصی همین اجرا ساخته می‌شوند تا دادهٔ موجود
// نتیجه را آلوده نکند.

const runId = randomUUID().slice(0, 8)
const PREFIX = `search-${runId}`
const ORIGIN = 'http://localhost:5173'

let app
let jobCategory
let classifiedCategory
let newsCategory
let businessCategory
const ids = { jobs: [], classifieds: [], news: [], businesses: [] }

before(async () => {
  app = await buildApp({ logger: false })

  const category = async (table) => {
    const { rows } = await query(
      `INSERT INTO ${table} (slug, name_fa) VALUES ($1, $2) RETURNING id`,
      [PREFIX, `دسته جست‌وجو ${runId}`],
    )
    return rows[0].id
  }
  jobCategory = await category('job_categories')
  classifiedCategory = await category('classified_categories')
  newsCategory = await category('news_categories')
  businessCategory = await category('business_categories')

  const job = async (slug, title, description, publishedAt) => {
    const { rows } = await query(
      `INSERT INTO job_ads
         (slug, company_name, category_id, title, description, employment_type,
          apply_url, status, published_at)
       VALUES ($1, 'شرکت آزمون جست‌وجو', $2, $3, $4, 'full_time',
               'https://example.test/apply', 'active', $5::timestamptz)
       RETURNING id`,
      [slug, jobCategory, title, description, publishedAt],
    )
    ids.jobs.push(String(rows[0].id))
  }

  // متن کامل medicinska در توضیح، ولی جدیدتر از آگهی‌ای که همان واژه در عنوان دارد.
  await job(`${PREFIX}-body`, 'Beta role', 'we need a medicinska team', '2024-06-01T00:00:00Z')
  await job(`${PREFIX}-title`, 'medicinska coordinator', 'other text', '2022-01-01T00:00:00Z')
  await job(`${PREFIX}-other`, 'Cooking chef', 'kitchen work only', '2021-01-01T00:00:00Z')

  const classified = async (slug, title, description, publishedAt) => {
    const { rows } = await query(
      `INSERT INTO classified_ads
         (slug, category_id, title, description, price_type, contact_email,
          status, published_at)
       VALUES ($1, $2, $3, $4, 'free', $5, 'active', $6::timestamptz)
       RETURNING id`,
      [slug, classifiedCategory, title, description, `${PREFIX}@example.test`, publishedAt],
    )
    ids.classifieds.push(String(rows[0].id))
  }
  await classified(`${PREFIX}-bike`, 'bicycle for sale', 'city bike, good condition', '2023-01-01T00:00:00Z')
  await classified(`${PREFIX}-desk`, 'office desk', 'solid wood desk', '2023-02-01T00:00:00Z')

  const news = async (slug, title, summary) => {
    const { rows } = await query(
      `INSERT INTO news_articles (slug, category_id, title, summary, status, published_at)
       VALUES ($1, $2, $3, $4, 'published', '2023-03-01T00:00:00Z')
       RETURNING id`,
      [slug, newsCategory, title, summary],
    )
    ids.news.push(String(rows[0].id))
  }
  await news(`${PREFIX}-news-hit`, 'خبر آزمون', 'متن خلاصه دربارهٔ medicinska vården')
  await news(`${PREFIX}-news-miss`, 'خبر دیگر', 'متن نامرتبط')

  const business = async (slug, name, tagline, description) => {
    const { rows } = await query(
      `INSERT INTO companies
         (slug, name, tagline, description, category_id, is_published, published_at)
       VALUES ($1, $2, $3, $4, $5, true, '2023-04-01T00:00:00Z')
       RETURNING id`,
      [slug, name, tagline, description, businessCategory],
    )
    ids.businesses.push(String(rows[0].id))
  }
  await business(`${PREFIX}-biz-body`, 'Vanlig AB', 'städning', 'vi erbjuder medicinska tjänster')
  await business(`${PREFIX}-biz-name`, 'Medicinska Vården AB', 'vård', 'annat')
})

after(async () => {
  await query('DELETE FROM job_ads WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM classified_ads WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM news_articles WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM companies WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM job_categories WHERE slug = $1', [PREFIX])
  await query('DELETE FROM classified_categories WHERE slug = $1', [PREFIX])
  await query('DELETE FROM news_categories WHERE slug = $1', [PREFIX])
  await query('DELETE FROM business_categories WHERE slug = $1', [PREFIX])
  await app?.close()
  await closePool()
})

function isFound(items, id) {
  return items.some((item) => String(item.id) === String(id))
}

test('a half-typed keyword matches by prefix in the body, not only whole words', async () => {
  const response = await app.inject({ method: 'GET', url: `/api/jobs?category=${PREFIX}&q=medic` })
  assert.equal(response.statusCode, 200, response.body)
  const items = response.json().items

  assert.ok(isFound(items, ids.jobs[0]), 'آگهی با medicinska در متن نباید با پیشوند medic گم شود')
  assert.ok(isFound(items, ids.jobs[1]))
  assert.ok(!isFound(items, ids.jobs[2]), 'آگهی نامرتبط نباید بیاید')
})

test('relevant title matches rank above newer body-only matches', async () => {
  const response = await app.inject({
    method: 'GET',
    url: `/api/jobs?category=${PREFIX}&q=medicinska`,
  })
  assert.equal(response.statusCode, 200, response.body)
  const order = response.json().items.map((item) => String(item.id))

  assert.deepEqual(
    order.slice(0, 2),
    [ids.jobs[1], ids.jobs[0]],
    'آگهی با واژه در عنوان باید بالاتر از آگهی جدیدترِ فقط-متن بیاید',
  )
})

test('search keeps its relevance order across cursor pages without duplicates', async () => {
  const first = await app.inject({
    method: 'GET',
    url: `/api/jobs?category=${PREFIX}&q=medicinska&limit=1`,
  })
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.json().hasMore, true)
  assert.equal(String(first.json().items[0].id), ids.jobs[1])

  const second = await app.inject({
    method: 'GET',
    url: `/api/jobs?category=${PREFIX}&q=medicinska&limit=1&cursor=${encodeURIComponent(first.json().nextCursor)}`,
  })
  assert.equal(second.statusCode, 200, second.body)
  assert.equal(String(second.json().items[0].id), ids.jobs[0])
  assert.equal(second.json().hasMore, false, 'صفحهٔ دوم آخرین صفحه است')
})

test('news search covers the summary vector; businesses rank name matches first', async () => {
  const news = await app.inject({
    method: 'GET',
    url: `/api/news?category=${PREFIX}&q=medicinska`,
  })
  assert.equal(news.statusCode, 200, news.body)
  assert.equal(news.json().items.length, 1)
  assert.equal(String(news.json().items[0].id), ids.news[0])

  const businesses = await app.inject({
    method: 'GET',
    url: `/api/businesses?category=${PREFIX}&q=medicinska`,
  })
  assert.equal(businesses.statusCode, 200, businesses.body)
  const order = businesses.json().items.map((item) => String(item.id))
  assert.deepEqual(order, [ids.businesses[1], ids.businesses[0]], 'نام مرتبط باید اول بیاید')
})

test('classifieds expose similar ads in the same category and exclude the current one', async () => {
  const response = await app.inject({ method: 'GET', url: `/api/classifieds/${PREFIX}-bike/similar` })
  assert.equal(response.statusCode, 200, response.body)
  const items = response.json().items
  assert.equal(items.length, 1)
  assert.equal(String(items[0].id), ids.classifieds[1])
  assert.equal(items[0].description, undefined, 'کارت مشابه هم فقط summary می‌برد')

  const jobs = await app.inject({ method: 'GET', url: `/api/jobs/${PREFIX}-title/similar` })
  assert.equal(jobs.statusCode, 200, jobs.body)
  const jobIds = jobs.json().items.map((item) => String(item.id))
  assert.ok(!jobIds.includes(ids.jobs[1]), 'خود آگهی نباید در مشابه‌ها باشد')
  assert.equal(jobIds.length, 2)

  const missing = await app.inject({ method: 'GET', url: `/api/jobs/${PREFIX}-missing/similar` })
  assert.equal(missing.statusCode, 404)
})

test('news and business relevance order survives cursor pages', async () => {
  const token = `rank${runId}`
  const createdAt = '2023-05-01T00:00:00Z'

  // سه خبر: تطبیق عنوان، سپس دو تطبیق خلاصه با تاریخ‌های متفاوت.
  for (const [index, title, summary] of [
    [1, `${token} title match`, 'متن دیگر'],
    [2, 'خبر خلاصه‌ای', `متن با ${token} و توضیح`],
    [3, 'خبر دیگر', `${token} در خلاصه`],
  ]) {
    await query(
      `INSERT INTO news_articles (slug, category_id, title, summary, status, published_at)
       VALUES ($1, $2, $3, $4, 'published', $5::timestamptz)`,
      [`${PREFIX}-rank-news-${index}`, newsCategory, title, summary, createdAt],
    )
  }

  // سه کسب‌وکار: تطبیق نام، سپس تگ‌لاین، سپس فقط متن معرفی.
  for (const [index, name, tagline, description] of [
    [1, `${token} butik`, 'خدمات', 'متن معرفی'],
    [2, 'فروشگاه آزمون', `${token} tjänst`, 'متن معرفی'],
    [3, 'کسب‌وکار سوم', 'خدمات', `${token} i beskrivning`],
  ]) {
    await query(
      `INSERT INTO companies
         (slug, name, tagline, description, category_id, is_published, published_at)
       VALUES ($1, $2, $3, $4, $5, true, $6::timestamptz)`,
      [`${PREFIX}-rank-biz-${index}`, name, tagline, description, businessCategory, createdAt],
    )
  }

  for (const [url, expected] of [
    [`/api/news?category=${PREFIX}&q=${token}`, `${PREFIX}-rank-news-1`],
    [`/api/businesses?category=${PREFIX}&q=${token}`, `${PREFIX}-rank-biz-1`],
  ]) {
    const full = await app.inject({ method: 'GET', url: `${url}&limit=50` })
    assert.equal(full.statusCode, 200, full.body)
    const fullSlugs = full.json().items.map((item) => item.slug)
    assert.equal(fullSlugs.length, 3, `${url}: هر سه ردیف باید پیدا شوند`)
    assert.equal(fullSlugs[0], expected, `${url}: مرتبط‌ترین ردیف اول نیست`)

    const first = await app.inject({ method: 'GET', url: `${url}&limit=1` })
    assert.equal(first.statusCode, 200, first.body)
    assert.equal(first.json().hasMore, true)
    const second = await app.inject({
      method: 'GET',
      url: `${url}&limit=1&cursor=${encodeURIComponent(first.json().nextCursor)}`,
    })
    assert.equal(second.statusCode, 200, second.body)

    assert.deepEqual(
      [first.json().items[0].slug, second.json().items[0].slug],
      fullSlugs.slice(0, 2),
      `${url}: ترتیب صفحهٔ دوم با مرتب‌سازی ارتباط نمی‌خواند`,
    )
  }
})

test('a malformed relevance cursor is rejected instead of paginating randomly', async () => {
  const bad = Buffer.from('1.2|not-a-date|3', 'utf8').toString('base64url')
  const response = await app.inject({
    method: 'GET',
    url: `/api/jobs?category=${PREFIX}&q=medicinska&cursor=${encodeURIComponent(bad)}`,
  })
  assert.equal(response.statusCode, 422)
  assert.equal(response.json().code, 'invalid_cursor')
})

test('origin header is not needed for public search, and caching stays public', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/news?q=medicinska' })
  assert.equal(response.statusCode, 200)
  assert.match(response.headers['cache-control'] ?? '', /public/)
  assert.ok(ORIGIN.startsWith('http'))
})

test('special characters in q never reach tsquery syntax (no 500) on every list route', async () => {
  for (const q of ['a:*&|!()', ':*&|!()', "o'brien; DROP TABLE x", '\\%_']) {
    for (const path of ['jobs', 'classifieds', 'news', 'businesses']) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/${path}?q=${encodeURIComponent(q)}`,
      })
      assert.equal(response.statusCode, 200, `${path} q=${q}: ${response.body}`)
      assert.ok(Array.isArray(response.json().items))
    }
  }
})

test('taxonomy lists active categories from each category table, including businesses', async () => {
  for (const [path, label] of [
    ['jobs', 'jobs'],
    ['classifieds', 'classifieds'],
    ['businesses', 'businesses'],
  ]) {
    const response = await app.inject({ method: 'GET', url: `/api/taxonomy/${path}` })
    assert.equal(response.statusCode, 200, `${label}: ${response.body}`)
    const body = response.json()
    assert.ok(body.categories.some((category) => category.slug === PREFIX), `${label} category`)
    assert.ok(Array.isArray(body.locations))
  }

  const all = await app.inject({ method: 'GET', url: '/api/taxonomy' })
  assert.equal(all.statusCode, 200, all.body)
  assert.ok(all.json().businesses.categories.some((category) => category.slug === PREFIX))

  await query('UPDATE business_categories SET is_active = false WHERE slug = $1', [PREFIX])
  try {
    const hidden = await app.inject({ method: 'GET', url: '/api/taxonomy/businesses' })
    assert.ok(!hidden.json().categories.some((category) => category.slug === PREFIX))
  } finally {
    await query('UPDATE business_categories SET is_active = true WHERE slug = $1', [PREFIX])
  }
})
