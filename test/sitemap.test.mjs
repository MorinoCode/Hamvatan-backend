import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// دادهٔ نقشهٔ سایت: هر بخش با یک کوئری کامل، فقط slug + lastmod.
// این تست ثابت می‌کند (۱) فقط ردیف‌های منتشرشده/فعال می‌آیند، (۲) lastmod
// معتبر و مرتب است، (۳) هیچ فیلد محتوایی/تماسی همراه نمی‌شود و (۴) نوع
// ناشناخته ۴۰۴ تمیز است.

const PREFIX = `sitemap-${randomUUID().slice(0, 8)}`
const PUBLISHED = '2020-06-01T10:00:00Z'
const OLDER = '2019-03-02T08:30:00Z'

let app
const categories = {}
const citySlug = `${PREFIX}-city`

async function createCategory(table) {
  const { rows } = await query(
    `INSERT INTO ${table} (slug, name_fa) VALUES ($1, $2) RETURNING id`,
    [PREFIX, `دسته نقشه سایت ${PREFIX}`],
  )
  return rows[0].id
}

async function apiGet(url) {
  return app.inject({ method: 'GET', url })
}

function findItem(payload, slug) {
  return payload.items.find((item) => item.slug === slug)
}

before(async () => {
  app = await buildApp({ logger: false })

  categories.news = await createCategory('news_categories')
  // دستهٔ بدون خبر: آرشیو خالی نباید در نقشه بیاید (صفحهٔ نازک).
  categories.newsEmpty = (
    await query(`INSERT INTO news_categories (slug, name_fa) VALUES ($1, $2) RETURNING id`, [
      `${PREFIX}-empty`,
      `دستهٔ خالی ${PREFIX}`,
    ])
  ).rows[0].id
  categories.jobs = await createCategory('job_categories')
  categories.jobsEmpty = (
    await query(`INSERT INTO job_categories (slug, name_fa) VALUES ($1, $2) RETURNING id`, [
      `${PREFIX}-job-empty`,
      `دستهٔ خالی شغل ${PREFIX}`,
    ])
  ).rows[0].id
  categories.classifieds = await createCategory('classified_categories')
  categories.classifiedsEmpty = (
    await query(`INSERT INTO classified_categories (slug, name_fa) VALUES ($1, $2) RETURNING id`, [
      `${PREFIX}-cls-empty`,
      `دستهٔ خالی متفرقه ${PREFIX}`,
    ])
  ).rows[0].id
  categories.businesses = await createCategory('business_categories')
  categories.businessesEmpty = (
    await query(`INSERT INTO business_categories (slug, name_fa) VALUES ($1, $2) RETURNING id`, [
      `${PREFIX}-biz-empty`,
      `دستهٔ خالی کسب‌وکار ${PREFIX}`,
    ])
  ).rows[0].id

  const { rows: cities } = await query(
    `INSERT INTO locations (slug, name_fa) VALUES ($1, 'شهر نقشه سایت') RETURNING id`,
    [citySlug],
  )
  categories.city = cities[0].id

  await query(
    `INSERT INTO news_articles
       (slug, category_id, title, summary, status, published_at, updated_at, title_sv, excerpt_sv, body_sv)
     VALUES ($1, $2, 'خبر نقشه سایت', 'خلاصه', 'published', $3::timestamptz, $3::timestamptz, NULL, NULL, NULL),
            ($4, $2, 'خبر پیش‌نویس', 'خلاصه', 'draft', $3::timestamptz, $3::timestamptz, NULL, NULL, NULL),
            ($5, $2, 'Nyhet med svensk rubrik', 'Sammanfattning', 'published', $3::timestamptz, $3::timestamptz, 'Svensk rubrik', 'Svensk sammanfattning', 'Svensk brodtext.'),
            ($6, $2, 'Halv svensk nyhet', 'Sammanfattning', 'published', $3::timestamptz, $3::timestamptz, 'Halv rubrik', NULL, NULL),
            ($7, $2, 'Svensk rubrik utan text', 'Sammanfattning', 'published', $3::timestamptz, $3::timestamptz, 'Svensk rubrik', 'Svensk sammanfattning', NULL)`,
    [
      `${PREFIX}-news`,
      categories.news,
      PUBLISHED,
      `${PREFIX}-news-draft`,
      `${PREFIX}-news-sv`,
      `${PREFIX}-news-sv-partial`,
      `${PREFIX}-news-sv-nobody`,
    ],
  )

  await query(
    `INSERT INTO job_ads
       (slug, company_name, category_id, location_id, title, description, employment_type,
        apply_url, status, published_at, updated_at)
     VALUES ($1, 'شرکت نقشه سایت', $2, $5, 'آگهی کاری نقشه سایت', 'توضیح', 'full_time',
             'https://example.test/apply', 'active', $3::timestamptz, $3::timestamptz),
            ($4, 'شرکت نقشه سایت', $2, $5, 'آگهی کاری غیرفعال', 'توضیح', 'full_time',
             'https://example.test/apply', 'draft', $3::timestamptz, $3::timestamptz)`,
    [`${PREFIX}-job`, categories.jobs, OLDER, `${PREFIX}-job-draft`, categories.city],
  )

  const { rows: classifiedRows } = await query(
    `INSERT INTO classified_ads
       (slug, category_id, title, description, price_type, contact_email,
        status, published_at, created_at, updated_at)
     VALUES ($1, $2, 'آگهی متفرقه نقشه سایت', 'توضیح', 'free', $3,
             'active', $4::timestamptz, $4::timestamptz, $4::timestamptz),
            ($5, $2, 'آگهی در صف بازبینی', 'توضیح', 'free', $3,
             'pending_review', $4::timestamptz, $4::timestamptz, $4::timestamptz)
     RETURNING id, slug`,
    [`${PREFIX}-classified`, categories.classifieds, `${PREFIX}@example.test`, PUBLISHED, `${PREFIX}-classified-pending`],
  )
  const classifiedId = classifiedRows.find((row) => row.slug === `${PREFIX}-classified`).id
  await query(
    `INSERT INTO classified_ad_images (ad_id, url, width, height, sort_order)
     VALUES ($1, '/api/media/classifieds/primary.webp', 800, 600, 0),
            ($1, '/api/media/classifieds/secondary.webp', 800, 600, 1)`,
    [classifiedId],
  )

  await query(
    `INSERT INTO companies (slug, name, category_id, location_id, is_published, published_at, updated_at, logo_url)
     VALUES ($1, 'کسب‌وکار نقشه سایت', $2, $5, true, $3::timestamptz, $3::timestamptz, '/api/media/businesses/logo.webp'),
            ($4, 'کسب‌وکار منتشرنشده', $2, $5, false, $3::timestamptz, $3::timestamptz, NULL)`,
    [
      `${PREFIX}-business`,
      categories.businesses,
      PUBLISHED,
      `${PREFIX}-business-hidden`,
      categories.city,
    ],
  )
})

after(async () => {
  await query('DELETE FROM news_articles WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM job_ads WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM classified_ads WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM companies WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM locations WHERE slug = $1', [citySlug])
  await query('DELETE FROM news_categories WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM job_categories WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM classified_categories WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM business_categories WHERE slug LIKE $1', [`${PREFIX}%`])
  await app.close()
  await closePool()
})

test('sitemap feed lists published slugs with an ISO lastmod for every section', async () => {
  const expected = {
    news: [`${PREFIX}-news`, PUBLISHED],
    jobs: [`${PREFIX}-job`, OLDER],
    classifieds: [`${PREFIX}-classified`, PUBLISHED],
    businesses: [`${PREFIX}-business`, PUBLISHED],
  }

  for (const [kind, [slug, publishedAt]] of Object.entries(expected)) {
    const response = await apiGet(`/api/sitemap/${kind}`)
    assert.equal(response.statusCode, 200, `${kind}: ${response.body}`)
    assert.equal(response.headers['content-type'], 'application/json; charset=utf-8')
    assert.match(
      String(response.headers['cache-control']),
      /public.*max-age=600/,
      `${kind}: خروجی باید کش لبه‌شدنی باشد`,
    )

    const payload = response.json()
    assert.equal(payload.kind, kind)
    assert.equal(typeof payload.count, 'number')
    assert.equal(payload.truncated, false)
    assert.equal(payload.count, payload.items.length)

    const item = findItem(payload, slug)
    assert.ok(item, `${kind}: ردیف منتشرشده در نقشه نیامد`)
    // فقط خبر پرچم دوزبانه دارد؛ خبر/آگهی متفرقه/کسب‌وکار تصویر هم می‌برند.
    const expectedKeys =
      kind === 'news'
        ? ['image', 'lastmod', 'slug', 'swedish']
        : kind === 'classifieds' || kind === 'businesses'
          ? ['image', 'lastmod', 'slug']
          : ['lastmod', 'slug']
    assert.deepEqual(
      Object.keys(item).sort(),
      expectedKeys,
      `${kind}: نقشه فقط کلیدهای مجاز را می‌برد`,
    )
    assert.equal(item.lastmod, new Date(publishedAt).toISOString())
    if (kind === 'classifieds') {
      assert.equal(item.image, '/api/media/classifieds/primary.webp')
    }
    if (kind === 'businesses') {
      assert.equal(item.image, '/api/media/businesses/logo.webp')
    }

    // هیچ فیلد محتوایی/تماسی/شناسه داخلی همراه نیست.
    assert.equal(item.title, undefined)
    assert.equal(item.description, undefined)
    assert.equal(item.contact_email, undefined)
    assert.equal(item.id, undefined)
  }
})

test('sitemap feed marks only news with a complete Swedish version', async () => {
  const response = await apiGet('/api/sitemap/news')
  assert.equal(response.statusCode, 200, response.body)
  const payload = response.json()

  assert.equal(findItem(payload, `${PREFIX}-news`).swedish, false)
  // هر دو فیلد سوئدی → یک نشانی دوم (/sv) در نقشه.
  assert.equal(findItem(payload, `${PREFIX}-news-sv`).swedish, true)
  // نیمه‌ترجمه (فقط تیتر سوئدی) نسخهٔ /sv ندارد و نباید alternate بگیرد.
  assert.equal(findItem(payload, `${PREFIX}-news-sv-partial`).swedish, false)
  // تیتر + خلاصهٔ سوئدی بدون متن هم نیمه‌ترجمه است: صفحهٔ /sv متن فارسی داشت.
  assert.equal(findItem(payload, `${PREFIX}-news-sv-nobody`).swedish, false)
})

test('sitemap feed excludes drafts, unpublished rows and pending review listings', async () => {
  const hidden = {
    news: `${PREFIX}-news-draft`,
    jobs: `${PREFIX}-job-draft`,
    classifieds: `${PREFIX}-classified-pending`,
    businesses: `${PREFIX}-business-hidden`,
  }

  for (const [kind, slug] of Object.entries(hidden)) {
    const response = await apiGet(`/api/sitemap/${kind}`)
    assert.equal(response.statusCode, 200, `${kind}: ${response.body}`)
    assert.equal(findItem(response.json(), slug), undefined, `${kind}: ردیف غیرعمومی در نقشه آمد`)
  }
})

test('sitemap feed is newest-first, with empty dates last', async () => {
  for (const kind of ['news', 'jobs', 'classifieds', 'businesses']) {
    const response = await apiGet(`/api/sitemap/${kind}`)
    assert.equal(response.statusCode, 200, `${kind}: ${response.body}`)

    const dates = response.json().items.map((item) => item.lastmod)
    const dated = dates.filter(Boolean)
    for (const value of dated) {
      assert.ok(!Number.isNaN(Date.parse(value)), `${kind}: lastmod نامعتبر ${value}`)
      assert.equal(new Date(value).toISOString(), value, `${kind}: lastmod باید ISO باشد`)
    }

    for (let index = 1; index < dated.length; index += 1) {
      assert.ok(
        Date.parse(dated[index - 1]) >= Date.parse(dated[index]),
        `${kind}: ترتیب نزولی lastmod رعایت نشده است`,
      )
    }

    // مقادیر تهی فقط بعد از همهٔ تاریخ‌دارها می‌آیند.
    const firstEmpty = dates.indexOf(null)
    if (firstEmpty !== -1) {
      assert.ok(dates.slice(firstEmpty).every((value) => value === null), `${kind}: lastmod تهی وسط لیست است`)
    }
  }
})

test('news categories feed lists only active categories that have published news', async () => {
  const response = await apiGet('/api/sitemap/news-categories')
  assert.equal(response.statusCode, 200, response.body)

  const item = findItem(response.json(), PREFIX)
  assert.ok(item, 'دستهٔ خبری دارای محتوا در نقشه نیامد')
  assert.equal(item.lastmod, new Date(PUBLISHED).toISOString())
  // نام نمایشی همان چیزی است که آرشیو در h1/title می‌گذارد؛ از دیتابیس می‌آید.
  assert.equal(item.name, `دسته نقشه سایت ${PREFIX}`)
  assert.ok(
    !findItem(response.json(), `${PREFIX}-empty`),
    'دستهٔ بدون خبر نباید در نقشهٔ سایت باشد',
  )
})

test('city/category feeds list only combinations that have content', async () => {
  const jobs = await apiGet('/api/sitemap/job-cities')
  assert.equal(jobs.statusCode, 200, jobs.body)
  const jobItem = findItem(jobs.json(), `${citySlug}/${PREFIX}`)
  assert.ok(jobItem, 'ترکیب شهر/دستهٔ آگهی کاری در نقشه نیامد')
  assert.equal(jobItem.lastmod, new Date(OLDER).toISOString())

  const businesses = await apiGet('/api/sitemap/business-cities')
  assert.equal(businesses.statusCode, 200, businesses.body)
  const businessItem = findItem(businesses.json(), `${citySlug}/${PREFIX}`)
  assert.ok(businessItem, 'ترکیب شهر/دستهٔ کسب‌وکار در نقشه نیامد')
  assert.equal(businessItem.lastmod, new Date(PUBLISHED).toISOString())
})

test('public lists filter by city and return a total only when asked', async () => {
  for (const kind of ['jobs', 'businesses']) {
    const base = `/api/${kind}?city=${citySlug}&category=${PREFIX}`

    const plain = await apiGet(base)
    assert.equal(plain.statusCode, 200, `${kind}: ${plain.body}`)
    assert.equal(plain.json().items.length, 1, `${kind}: فیلتر شهر/دسته`)
    assert.equal(plain.json().total, undefined, `${kind}: total فقط با includeTotal`)

    const counted = await apiGet(`${base}&includeTotal=1`)
    assert.equal(counted.statusCode, 200, `${kind}: ${counted.body}`)
    assert.equal(counted.json().total, 1, `${kind}: شمارش ترکیب واقعی`)

    const empty = await apiGet(`/api/${kind}?city=${citySlug}&category=${PREFIX}-none&includeTotal=1`)
    assert.equal(empty.statusCode, 200, `${kind}: ${empty.body}`)
    assert.equal(empty.json().total, 0, `${kind}: ترکیب خالی باید صفر باشد`)
    assert.deepEqual(empty.json().items, [], `${kind}: ترکیب خالی آیتم ندارد`)
  }

  const invalid = await apiGet('/api/jobs?city=Not%20A%20Slug')
  assert.equal(invalid.statusCode, 422)
  assert.ok(invalid.json().fields?.city, 'خطای فیلد city باید برگردد')
})

test('an unknown sitemap section is a clean 404', async () => {
  const response = await apiGet('/api/sitemap/nope')
  assert.equal(response.statusCode, 404)
  assert.equal(response.json().code, 'not_found')
  assert.equal(response.headers['cache-control'], 'no-store')

  const ok = await apiGet('/api/sitemap/news')
  assert.equal(ok.statusCode, 200)
  assert.equal(ok.headers['cache-control'], 'public, max-age=600, stale-while-revalidate=3600')
})

test('job, classified and business category feeds list only active categories with content', async () => {
  const checks = [
    ['job-categories', `${PREFIX}-job-empty`, OLDER],
    ['classified-categories', `${PREFIX}-cls-empty`, PUBLISHED],
    ['business-categories', `${PREFIX}-biz-empty`, PUBLISHED],
  ]

  for (const [kind, emptySlug, expectedDate] of checks) {
    const response = await apiGet(`/api/sitemap/${kind}`)
    assert.equal(response.statusCode, 200, `${kind}: ${response.body}`)
    const payload = response.json()
    const item = findItem(payload, PREFIX)
    assert.ok(item, `${kind}: دستهٔ فعال دارای محتوا باید در نقشه باشد`)
    assert.deepEqual(Object.keys(item).sort(), ['lastmod', 'slug'])
    assert.equal(item.lastmod, new Date(expectedDate).toISOString())
    assert.equal(findItem(payload, emptySlug), undefined, `${kind}: دستهٔ خالی نباید در نقشه باشد`)
  }
})

test('sitemap lastmod advances when a published row is edited', async () => {
  const edited = [
    ['news', 'news_articles', `${PREFIX}-news`, PUBLISHED],
    ['jobs', 'job_ads', `${PREFIX}-job`, OLDER],
    ['classifieds', 'classified_ads', `${PREFIX}-classified`, PUBLISHED],
    ['businesses', 'companies', `${PREFIX}-business`, PUBLISHED],
  ]

  for (const [kind, table, slug, publishedAt] of edited) {
    await query(`UPDATE ${table} SET updated_at = now() WHERE slug = $1`, [slug])
    const response = await apiGet(`/api/sitemap/${kind}`)
    assert.equal(response.statusCode, 200, `${kind}: ${response.body}`)
    const item = findItem(response.json(), slug)
    assert.ok(item, `${kind}: آیتم ویرایش‌شده باید در نقشه باشد`)
    assert.ok(
      Date.parse(item.lastmod) > Date.parse(publishedAt),
      `${kind}: lastmod باید پس از ویرایش از published_at جدیدتر باشد`,
    )
  }
})
