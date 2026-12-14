import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// صفحه‌بندی فهرست‌ها: قرارداد { items, total, limit, offset }، ترتیب پایدار
// (tiebreaker با id)، و مرزهای صفحه‌ای که ردیف را تکرار یا گم نمی‌کنند.
// ردیف‌های تست همه زمان انتشار/ساخت یکسان دارند تا حالت تساوی کلید مرتب‌سازی
// ساخته شود؛ هر فهرست با فیلتر اختصاصی همان اجرا جدا می‌شود.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const stamp = '2020-01-01T00:00:00Z'
const PREFIX = `page-${runId}`
const ROWS = 6
const QUEUE_ROWS = 7
const password = 'PaginationPass123!'
const adminEmail = `pagination-${runId}@example.test`

let app
let adminCookie
let newsCategory
let jobCategory
let classifiedCategory
let businessCategory
let advertiserId
const seeded = {
  news: [],
  jobs: [],
  classifieds: [],
  businesses: [],
  requests: [],
  listings: [],
  campaigns: [],
  advertisers: [],
}

async function signup(email, displayName) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { displayName, email, password },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.cookies.find((cookie) => cookie.name === 'tillsamans_sid')?.value
}

async function createCategory(table) {
  const { rows } = await query(
    `INSERT INTO ${table} (slug, name_fa) VALUES ($1, $2) RETURNING id`,
    [PREFIX, `دسته آزمون ${runId}`],
  )
  return rows[0].id
}

async function seedNews(categoryId) {
  for (let i = 0; i < ROWS; i += 1) {
    const { rows } = await query(
      `INSERT INTO news_articles (slug, category_id, title, summary, status, published_at)
       VALUES ($1, $2, $3, 'خلاصه آزمون صفحه‌بندی', 'published', $4::timestamptz)
       RETURNING id`,
      [`${PREFIX}-news-${i}`, categoryId, `خبر صفحه‌بندی ${i}`, stamp],
    )
    seeded.news.push(String(rows[0].id))
  }
}

async function seedJobs(categoryId) {
  for (let i = 0; i < ROWS; i += 1) {
    const { rows } = await query(
      `INSERT INTO job_ads
         (slug, company_name, category_id, title, description, employment_type,
          apply_url, status, published_at)
       VALUES ($1, 'شرکت آزمون', $2, $3, 'توضیح آزمون صفحه‌بندی', 'full_time',
               'https://example.test/apply', 'active', $4::timestamptz)
       RETURNING id`,
      [`${PREFIX}-job-${i}`, categoryId, `آگهی کاری ${i}`, stamp],
    )
    seeded.jobs.push(String(rows[0].id))
  }
}

async function seedClassifieds(categoryId) {
  for (let i = 0; i < ROWS; i += 1) {
    const { rows } = await query(
      `INSERT INTO classified_ads
         (slug, category_id, title, description, price_type, contact_email,
          status, published_at, created_at)
       VALUES ($1, $2, $3, 'توضیح آزمون صفحه‌بندی', 'free', $4,
               'active', $5::timestamptz, $5::timestamptz)
       RETURNING id`,
      [`${PREFIX}-classified-${i}`, categoryId, `آگهی متفرقه ${i}`, `${PREFIX}@example.test`, stamp],
    )
    seeded.classifieds.push(String(rows[0].id))
  }
}

async function seedBusinesses(categoryId) {
  for (let i = 0; i < ROWS; i += 1) {
    const { rows } = await query(
      `INSERT INTO companies (slug, name, category_id, is_published, published_at)
       VALUES ($1, $2, $3, true, $4::timestamptz)
       RETURNING id`,
      [`${PREFIX}-business-${i}`, `کسب‌وکار آزمون ${i}`, categoryId, stamp],
    )
    seeded.businesses.push(String(rows[0].id))
  }
}

async function seedAdRequests() {
  for (let i = 0; i < QUEUE_ROWS; i += 1) {
    const { rows } = await query(
      `INSERT INTO ad_requests
         (advertiser_name, contact_name, contact_email, placement_code, type,
          title, target_url, created_at)
       VALUES ($1, 'آزمون صفحه‌بندی', $2, 'home-hero', 'text_link',
               $3, 'https://example.test/pagination', $4::timestamptz)
       RETURNING id`,
      [`${PREFIX} Advertiser ${i}`, `${PREFIX}-${i}@example.test`, `${PREFIX} request ${i}`, stamp],
    )
    seeded.requests.push(String(rows[0].id))
  }
}

async function seedPendingListings(categoryId) {
  for (let i = 0; i < QUEUE_ROWS; i += 1) {
    const { rows } = await query(
      `INSERT INTO classified_ads
         (slug, category_id, title, description, price_type, contact_email,
          status, created_at)
       VALUES ($1, $2, $3, 'توضیح آزمون صف بازبینی', 'free', $4,
               'pending_review', $5::timestamptz)
       RETURNING id`,
      [
        `${PREFIX}-pending-${i}`,
        categoryId,
        `${PREFIX} pending listing ${i}`,
        `${PREFIX}-pending-${i}@example.test`,
        stamp,
      ],
    )
    seeded.listings.push(String(rows[0].id))
  }
}

async function seedAdvertiserAndCampaigns() {
  const { rows } = await query(
    `INSERT INTO advertisers (name, contact_email)
     VALUES ($1, $2) RETURNING id`,
    [`${PREFIX} advertiser`, `${PREFIX}-ads@example.test`],
  )
  advertiserId = String(rows[0].id)
  seeded.advertisers.push(advertiserId)

  for (let i = 0; i < QUEUE_ROWS; i += 1) {
    const created = await query(
      `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at, created_at)
       VALUES ($1, $2, 'draft', now(), now() + interval '30 days', $3::timestamptz)
       RETURNING id`,
      [advertiserId, `${PREFIX} campaign ${i}`, stamp],
    )
    seeded.campaigns.push(String(created.rows[0].id))
  }

  for (let i = 1; i < 4; i += 1) {
    const other = await query(
      `INSERT INTO advertisers (name, contact_email)
       VALUES ($1, $2) RETURNING id`,
      [`${PREFIX} advertiser ${i}`, `${PREFIX}-ads${i}@example.test`],
    )
    seeded.advertisers.push(String(other.rows[0].id))
  }
}

async function apiGet(url, cookie) {
  return app.inject({
    method: 'GET',
    url,
    ...(cookie ? { cookies: { tillsamans_sid: cookie } } : {}),
  })
}

/** صفحه‌های یک فهرست را می‌گیرد و تکرار/جاافتادگی ردیف را بررسی می‌کند. */
async function assertStablePages({ url, ids, limit, cookie, expectedTotal }) {
  const seen = new Set()
  let offset = 0

  while (offset < ids.length) {
    const separator = url.includes('?') ? '&' : '?'
    const response = await apiGet(`${url}${separator}limit=${limit}&offset=${offset}`, cookie)
    assert.equal(response.statusCode, 200, response.body)

    const page = response.json()
    assert.ok(Array.isArray(page.items), 'پاسخ باید { items, ... } باشد')
    assert.equal(page.limit, limit)
    assert.equal(page.offset, offset)
    assert.equal(typeof page.total, 'number')
    if (expectedTotal !== undefined) assert.equal(page.total, expectedTotal)
    assert.ok(page.items.length <= limit, 'سقف limit رعایت می‌شود')

    for (const item of page.items) {
      const id = String(item.id)
      if (ids.includes(id)) {
        assert.ok(!seen.has(id), `ردیف ${id} در دو صفحه تکرار شده است`)
        seen.add(id)
      }
    }

    offset += limit
  }

  for (const id of ids) {
    assert.ok(seen.has(id), `ردیف ${id} در هیچ صفحه‌ای نیامد`)
  }
}

/** مسیر cursor را تا انتها طی می‌کند و شناسه‌های تکراری را رد می‌کند. */
async function walkCursor({ url, cookie, maxPages = 12 }) {
  const seen = new Set()
  let cursor = null
  let pages = 0

  do {
    const separator = url.includes('?') ? '&' : '?'
    const cursorQuery = cursor ? `${separator}cursor=${encodeURIComponent(cursor)}` : ''
    const response = await apiGet(`${url}${cursorQuery}`, cookie)
    assert.equal(response.statusCode, 200, response.body)
    const page = response.json()

    assert.ok(Array.isArray(page.items))
    assert.equal(typeof page.hasMore, 'boolean')
    assert.equal(page.total, undefined, 'در حالت cursor شمارش کل برگردانده نمی‌شود')

    for (const item of page.items) {
      const id = String(item.id)
      assert.ok(!seen.has(id), `ردیف ${id} در دو صفحه cursor تکرار شده است`)
      seen.add(id)
    }

    cursor = page.nextCursor
    pages += 1
    if (!page.hasMore) assert.equal(cursor, null)
  } while (cursor && pages < maxPages)

  return seen
}

before(async () => {
  app = await buildApp({ logger: false })

  newsCategory = await createCategory('news_categories')
  jobCategory = await createCategory('job_categories')
  classifiedCategory = await createCategory('classified_categories')
  businessCategory = await createCategory('business_categories')

  await seedNews(newsCategory)
  await seedJobs(jobCategory)
  await seedClassifieds(classifiedCategory)
  await seedBusinesses(businessCategory)
  await seedAdRequests()
  await seedPendingListings(classifiedCategory)
  await seedAdvertiserAndCampaigns()

  adminCookie = await signup(adminEmail, 'مدیر صفحه‌بندی')
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [adminEmail])
})

after(async () => {
  await query('DELETE FROM ad_requests WHERE advertiser_name LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM classified_ads WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM job_ads WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM news_articles WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM companies WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM ad_campaigns WHERE advertiser_id = ANY($1::bigint[])', [seeded.advertisers])
  await query('DELETE FROM advertisers WHERE name LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM news_categories WHERE slug = $1', [PREFIX])
  await query('DELETE FROM job_categories WHERE slug = $1', [PREFIX])
  await query('DELETE FROM classified_categories WHERE slug = $1', [PREFIX])
  await query('DELETE FROM business_categories WHERE slug = $1', [PREFIX])
  await query('DELETE FROM users WHERE email = $1', [adminEmail])
  await app.close()
  await closePool()
})

test('public lists page with a keyset cursor and never return a total', async () => {
  const pages = [
    { url: `/api/news?category=${PREFIX}`, ids: seeded.news },
    { url: `/api/jobs?category=${PREFIX}`, ids: seeded.jobs },
    { url: `/api/classifieds?category=${PREFIX}`, ids: seeded.classifieds },
    { url: `/api/businesses?category=${PREFIX}`, ids: seeded.businesses },
  ]

  for (const { url } of pages) {
    const response = await apiGet(`${url}&limit=2`)
    assert.equal(response.statusCode, 200, response.body)
    const page = response.json()

    assert.ok(Array.isArray(page.items), `${url} باید items داشته باشد`)
    assert.equal(page.limit, 2)
    assert.equal(page.items.length, 2)
    assert.equal(page.hasMore, true)
    assert.equal(typeof page.nextCursor, 'string')
    assert.match(page.nextCursor, /^[A-Za-z0-9_-]+$/)

    // هیچ شمارش کل یا offset‌ای در پاسخ نیست (تعداد ردیف‌ها در پاسخ، هزینه و
    // پیمایش کار نیست).
    assert.equal(page.total, undefined, `${url}: total نباید برگردد`)
    assert.equal(page.offset, undefined, `${url}: offset نباید برگردد`)
  }
})

test('public cursor pages are disjoint and cover every row when published_at ties', async () => {
  const lists = [
    { url: `/api/news?category=${PREFIX}`, ids: seeded.news },
    { url: `/api/jobs?category=${PREFIX}`, ids: seeded.jobs },
    { url: `/api/classifieds?category=${PREFIX}`, ids: seeded.classifieds },
    { url: `/api/businesses?category=${PREFIX}`, ids: seeded.businesses },
  ]

  for (const { url, ids } of lists) {
    const seen = await walkCursor({ url: `${url}&limit=2` })
    assert.equal(seen.size, ids.length, `${url}: تعداد ردیف‌های پیمایش‌شده با فیلتر نمی‌خواند`)
    for (const id of ids) assert.ok(seen.has(id), `${url}: ردیف ${id} در هیچ صفحه‌ای نیامد`)
  }
})

test('two consecutive cursor pages are disjoint and repeat identically', async () => {
  const lists = [
    `/api/news?category=${PREFIX}`,
    `/api/jobs?category=${PREFIX}`,
    `/api/classifieds?category=${PREFIX}`,
    `/api/businesses?category=${PREFIX}`,
  ]

  for (const url of lists) {
    const pageOne = await apiGet(`${url}&limit=2`)
    assert.equal(pageOne.statusCode, 200, pageOne.body)
    const cursor = pageOne.json().nextCursor
    const pageTwo = await apiGet(`${url}&limit=2&cursor=${encodeURIComponent(cursor)}`)
    assert.equal(pageTwo.statusCode, 200, pageTwo.body)

    const first = pageOne.json().items.map((item) => String(item.id))
    const second = pageTwo.json().items.map((item) => String(item.id))
    assert.equal(first.length, 2)
    assert.equal(second.length, 2)
    assert.equal(first.filter((id) => second.includes(id)).length, 0, `${url}: صفحه ۱ و ۲ هم‌پوشانی دارند`)

    // همان درخواست اول دوباره: ترتیب پایدار، حتی وقتی published_at برابر است.
    const repeated = await apiGet(`${url}&limit=2`)
    assert.deepEqual(
      repeated.json().items.map((item) => String(item.id)),
      first,
      `${url}: ترتیب دو درخواست متوالی یکسان نیست`,
    )
  }
})

test('public lists end with a short page and hasMore=false', async () => {
  const lists = [
    [`/api/news?category=${PREFIX}`, seeded.news],
    [`/api/jobs?category=${PREFIX}`, seeded.jobs],
    [`/api/classifieds?category=${PREFIX}`, seeded.classifieds],
    [`/api/businesses?category=${PREFIX}`, seeded.businesses],
  ]

  for (const [url, ids] of lists) {
    // ROWS=6 و limit=4 → صفحهٔ دوم فقط ۲ ردیف دارد و آخرین صفحه است.
    const first = await apiGet(`${url}&limit=4`)
    const last = await apiGet(`${url}&limit=4&cursor=${encodeURIComponent(first.json().nextCursor)}`)
    assert.equal(last.statusCode, 200, last.body)
    assert.equal(last.json().items.length, ids.length - 4, `${url}: ردیف‌های صفحهٔ آخر`)
    assert.equal(last.json().hasMore, false, `${url}: صفحهٔ آخر hasMore ندارد`)
    assert.equal(last.json().nextCursor, null, `${url}: صفحهٔ آخر nextCursor ندارد`)

    // limit (سقف مجاز ۵۰) بزرگ‌تر از تعداد ردیف‌ها: همه در یک صفحه، بدون خطا.
    const single = await apiGet(`${url}&limit=50`)
    assert.equal(single.statusCode, 200, single.body)
    assert.equal(single.json().items.length, ids.length, `${url}: limit > total`)
    assert.equal(single.json().limit, 50)
    assert.equal(single.json().hasMore, false)
    assert.equal(single.json().nextCursor, null)
  }
})

test('a public row inserted ahead of the cursor never duplicates the walk', async () => {
  const url = `/api/news?category=${PREFIX}&limit=2`
  const first = await apiGet(url)
  assert.equal(first.statusCode, 200, first.body)

  // خبری «جدیدتر» از cursor درج می‌شود؛ با offset این کار صفحه‌ها را جابه‌جا
  // می‌کرد و یک ردیف دو بار دیده می‌شد. keyset به آن کاری ندارد.
  const inserted = await query(
    `INSERT INTO news_articles (slug, category_id, title, summary, status, published_at)
     VALUES ($1, $2, $3, 'خلاصه آزمون درج', 'published', '2021-01-01T00:00:00Z'::timestamptz)
     RETURNING id`,
    [`${PREFIX}-news-inserted`, newsCategory, `${PREFIX} inserted`],
  )
  const insertedId = String(inserted.rows[0].id)

  try {
    const seen = new Set(first.json().items.map((item) => String(item.id)))
    let cursor = first.json().nextCursor

    while (cursor) {
      const response = await apiGet(`${url}&cursor=${encodeURIComponent(cursor)}`)
      assert.equal(response.statusCode, 200, response.body)
      const page = response.json()
      assert.equal(page.total, undefined)
      for (const item of page.items) {
        const id = String(item.id)
        assert.ok(!seen.has(id), `ردیف ${id} پس از درج وسط پیمایش تکرار شد`)
        seen.add(id)
      }
      cursor = page.nextCursor
    }

    for (const id of seeded.news) assert.ok(seen.has(id), `خبر ${id} جا افتاد`)
    assert.ok(!seen.has(insertedId), 'خبر تازه نباید در ادامهٔ پیمایش ظاهر شود')
  } finally {
    await query('DELETE FROM news_articles WHERE id = $1', [insertedId])
  }
})

test('panel review queues report total and page without gaps', async () => {
  const requests = await apiGet(
    `/api/admin/ad-requests?q=${PREFIX}&limit=3&offset=0`,
    adminCookie,
  )
  assert.equal(requests.statusCode, 200, requests.body)
  assert.equal(requests.json().total, QUEUE_ROWS)
  assert.equal(requests.json().items.length, 3)

  await assertStablePages({
    url: `/api/admin/ad-requests?q=${PREFIX}`,
    ids: seeded.requests,
    limit: 3,
    cookie: adminCookie,
    expectedTotal: QUEUE_ROWS,
  })

  const listings = await apiGet(
    `/api/admin/listings?q=${PREFIX}%20pending&status=pending_review&limit=3&offset=0`,
    adminCookie,
  )
  assert.equal(listings.statusCode, 200, listings.body)
  assert.equal(listings.json().total, QUEUE_ROWS)

  await assertStablePages({
    url: `/api/admin/listings?q=${PREFIX}%20pending&status=pending_review`,
    ids: seeded.listings,
    limit: 3,
    cookie: adminCookie,
    expectedTotal: QUEUE_ROWS,
  })
})

test('campaigns, advertisers and team are paginated with a real total', async () => {
  const campaigns = await apiGet(
    `/api/admin/campaigns?advertiserId=${advertiserId}&limit=3&offset=0`,
    adminCookie,
  )
  assert.equal(campaigns.statusCode, 200, campaigns.body)
  assert.equal(campaigns.json().total, QUEUE_ROWS, 'سقف ۲۰۰ دیگر بی‌صدا نمی‌برد')

  await assertStablePages({
    url: `/api/admin/campaigns?advertiserId=${advertiserId}`,
    ids: seeded.campaigns,
    limit: 3,
    cookie: adminCookie,
    expectedTotal: QUEUE_ROWS,
  })

  const { rows: advertiserCount } = await query('SELECT count(*)::int AS n FROM advertisers')
  const advertisers = await apiGet('/api/admin/advertisers?limit=2&offset=0', adminCookie)
  assert.equal(advertisers.statusCode, 200, advertisers.body)
  assert.equal(advertisers.json().total, advertiserCount[0].n)
  assert.equal(advertisers.json().items.length, 2)

  const { rows: teamCount } = await query(
    "SELECT count(*)::int AS n FROM users WHERE role IN ('admin', 'moderator')",
  )
  const team = await apiGet('/api/admin/team?limit=1&offset=0', adminCookie)
  assert.equal(team.statusCode, 200, team.body)
  assert.equal(team.json().total, teamCount[0].n)
  assert.equal(team.json().items.length, 1)
})

/** پیمایش کامل یک فهرست با limit کوچک؛ تکرار ردیف، total و تعداد هر صفحه را می‌سنجد. */
async function walkOffsetPages({ url, cookie, limit = 2 }) {
  const seen = new Set()
  let offset = 0
  let total = null
  let guard = 0

  while (total === null || offset < total) {
    guard += 1
    assert.ok(guard <= 200, 'تعداد صفحه‌ها معقول است')
    const separator = url.includes('?') ? '&' : '?'
    const response = await apiGet(`${url}${separator}limit=${limit}&offset=${offset}`, cookie)
    assert.equal(response.statusCode, 200, response.body)

    const page = response.json()
    assert.equal(page.limit, limit)
    assert.equal(page.offset, offset)
    if (total === null) total = page.total
    assert.equal(page.total, total, 'total بین صفحه‌های متوالی تغییر می‌کند')
    assert.equal(
      page.items.length,
      Math.min(limit, total - offset),
      'اندازهٔ هر صفحه با total هم‌خوان نیست',
    )

    for (const item of page.items) {
      const id = String(item.id)
      assert.ok(!seen.has(id), `ردیف ${id} در دو صفحه تکرار شده است`)
      seen.add(id)
    }

    offset += limit
  }

  assert.equal(seen.size, total, 'مجموع صفحه‌ها برابر total نیست')
  return seen
}

test('panel advertisers and team paginate completely, without overlap or reordering', async () => {
  for (const url of ['/api/admin/advertisers', '/api/admin/team']) {
    await walkOffsetPages({ url, cookie: adminCookie, limit: 2 })

    const first = await apiGet(`${url}?limit=2&offset=0`, adminCookie)
    const repeated = await apiGet(`${url}?limit=2&offset=0`, adminCookie)
    assert.deepEqual(
      repeated.json().items.map((item) => String(item.id)),
      first.json().items.map((item) => String(item.id)),
      `${url}: ترتیب بین دو درخواست متوالی پایدار نیست`,
    )
  }
})

test('cursor mode pages review queues without duplicates or a count', async () => {
  const requests = await walkCursor({
    url: `/api/admin/ad-requests?q=${PREFIX}&mode=cursor&limit=2&sort=oldest`,
    cookie: adminCookie,
  })
  for (const id of seeded.requests) assert.ok(requests.has(id), `درخواست ${id} در cursor نیامد`)

  const listings = await walkCursor({
    url: `/api/admin/listings?q=${PREFIX}%20pending&mode=cursor&limit=2&status=pending_review`,
    cookie: adminCookie,
  })
  for (const id of seeded.listings) assert.ok(listings.has(id), `آگهی ${id} در cursor نیامد`)
})

test('cursor keeps the queue complete when a row is inserted mid-walk', async () => {
  const url = `/api/admin/ad-requests?q=${PREFIX}&mode=cursor&sort=oldest&limit=2`
  const first = await apiGet(url, adminCookie)
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.json().hasMore, true)

  // ردیف تازه «قدیمی‌تر از cursor» درج می‌شود؛ این همان حالتی است که در offset
  // صفحه‌ها را جابه‌جا می‌کند و یک ردیف را دو بار نشان می‌دهد.
  const inserted = await query(
    `INSERT INTO ad_requests
       (advertiser_name, contact_name, contact_email, placement_code, type,
        title, target_url, created_at)
     VALUES ($1, 'آزمون درج', $2, 'home-hero', 'text_link', $3,
             'https://example.test/inserted-mid-walk', '2019-12-31T00:00:00Z'::timestamptz)
     RETURNING id`,
    [`${PREFIX} Inserted`, `${PREFIX}-inserted@example.test`, `${PREFIX} inserted`],
  )
  const insertedId = String(inserted.rows[0].id)

  try {
    const seen = new Set(first.json().items.map((item) => String(item.id)))
    let cursor = first.json().nextCursor
    let pages = 1

    while (cursor) {
      pages += 1
      const response = await apiGet(`${url}&cursor=${encodeURIComponent(cursor)}`, adminCookie)
      assert.equal(response.statusCode, 200, response.body)
      const page = response.json()
      for (const item of page.items) {
        const id = String(item.id)
        assert.ok(!seen.has(id), `ردیف ${id} پس از درج وسط پیمایش تکرار شد`)
        seen.add(id)
      }
      assert.equal(page.total, undefined, 'در حالت cursor شمارش کل نمی‌آید')
      cursor = page.nextCursor
    }

    assert.equal(pages, 4, 'پیمایش باید تا صفحهٔ آخر برسد')
    for (const id of seeded.requests) assert.ok(seen.has(id), `درخواست ${id} جا افتاد`)
    assert.ok(!seen.has(insertedId), 'ردیف تازه نباید در صفحه‌های بعد ظاهر شود')
  } finally {
    await query('DELETE FROM ad_requests WHERE id = $1', [insertedId])
  }
})

test('the last cursor page reports hasMore=false and no nextCursor', async () => {
  const single = await apiGet(`/api/admin/ad-requests?q=${PREFIX}&mode=cursor&limit=100`, adminCookie)
  assert.equal(single.statusCode, 200, single.body)
  assert.equal(single.json().hasMore, false)
  assert.equal(single.json().nextCursor, null)
  assert.equal(single.json().items.length, QUEUE_ROWS)
})

test('equal created_at keeps a deterministic id order across cursor pages', async () => {
  const url = `/api/admin/ad-requests?q=${PREFIX}&mode=cursor&sort=oldest&limit=3`
  const first = await apiGet(url, adminCookie)
  assert.equal(first.statusCode, 200, first.body)

  const second = await apiGet(`${url}&cursor=${encodeURIComponent(first.json().nextCursor)}`, adminCookie)
  assert.equal(second.statusCode, 200, second.body)

  const ids = [...first.json().items, ...second.json().items].map((item) => Number(item.id))
  for (let index = 1; index < ids.length; index += 1) {
    assert.ok(ids[index] > ids[index - 1], 'با created_at برابر، ترتیب id یکنواخت نیست')
  }

  const repeated = await apiGet(url, adminCookie)
  assert.deepEqual(
    repeated.json().items.map((item) => String(item.id)),
    first.json().items.map((item) => String(item.id)),
  )
})

test('a malformed cursor or an out-of-range limit is rejected in cursor mode', async () => {
  for (const url of ['/api/admin/ad-requests', '/api/admin/listings', '/api/admin/audit']) {
    const bad = await apiGet(`${url}?mode=cursor&cursor=not-a-cursor`, adminCookie)
    assert.equal(bad.statusCode, 422, url)
    assert.equal(bad.json().code, 'invalid_cursor', url)

    for (const queryString of ['limit=101', 'limit=0']) {
      const response = await apiGet(`${url}?mode=cursor&${queryString}`, adminCookie)
      assert.equal(response.statusCode, 422, `${url}?${queryString}`)
      assert.equal(response.json().code, 'invalid_query')
    }
  }
})

test('audit log walks with a keyset cursor', async () => {
  // ویرایش برچسب جایگاه، یک ردیف audit قابل ردیابی می‌سازد.
  const placements = await apiGet('/api/admin/placements', adminCookie)
  assert.equal(placements.statusCode, 200, placements.body)
  const target = placements.json()[0]
  const patch = (label) =>
    app.inject({
      method: 'PATCH',
      url: `/api/admin/placements/${encodeURIComponent(target.code)}`,
      headers: { origin: ORIGIN },
      cookies: { tillsamans_sid: adminCookie },
      payload: { label },
    })

  const first = await patch(`${target.label} ${runId}`)
  assert.equal(first.statusCode, 200, first.body)
  const second = await patch(target.label)
  assert.equal(second.statusCode, 200, second.body)
  const { rows: placementAudit } = await query(
    `SELECT before_data, after_data FROM admin_audit_log
      WHERE action = 'placement.update' AND entity_type = 'placement' AND entity_id = $1
      ORDER BY id DESC LIMIT 2`,
    [target.code],
  )
  assert.equal(placementAudit.length, 2, 'هر PATCH جایگاه یک ردیف audit می‌سازد')
  assert.equal(placementAudit[0].after_data.label_fa, target.label)

  const page = await apiGet('/api/admin/audit?mode=cursor&limit=1', adminCookie)
  assert.equal(page.statusCode, 200, page.body)
  assert.equal(page.json().limit, 1)
  assert.equal(typeof page.json().hasMore, 'boolean')
  assert.equal(page.json().total, undefined, 'cursor شمارش کل ندارد')

  const seen = await walkCursor({ url: '/api/admin/audit?mode=cursor&limit=2', cookie: adminCookie })
  assert.ok(seen.size >= 2, 'حداقل دو رویداد audit پیمایش شد')
})

test('public lists reject offset, an out-of-range limit and a malformed cursor', async () => {
  const publicUrls = ['/api/news', '/api/jobs', '/api/classifieds', '/api/businesses']
  for (const url of publicUrls) {
    for (const queryString of ['limit=101', 'limit=0', 'offset=-1', 'offset=2']) {
      const response = await apiGet(`${url}?${queryString}`)
      assert.equal(response.statusCode, 422, `${url}?${queryString}`)
      assert.equal(response.json().code, 'invalid_query', `${url}?${queryString}`)
    }

    const badCursor = await apiGet(`${url}?cursor=not-a-cursor`)
    assert.equal(badCursor.statusCode, 422, url)
    assert.equal(badCursor.json().code, 'invalid_cursor', url)

    // offset=0 فقط برای سازگاری با کلاینت قدیمیِ صفحهٔ اول بی‌صدا پذیرفته می‌شود.
    const firstPage = await apiGet(`${url}?offset=0`)
    assert.equal(firstPage.statusCode, 200, `${url}?offset=0`)
  }

  const adminUrls = [
    '/api/admin/ad-requests',
    '/api/admin/listings',
    '/api/admin/campaigns',
    '/api/admin/advertisers',
    '/api/admin/team',
    '/api/admin/audit',
  ]
  for (const url of adminUrls) {
    for (const queryString of ['limit=101', 'limit=0', 'offset=-1']) {
      const response = await apiGet(`${url}?${queryString}`, adminCookie)
      assert.equal(response.statusCode, 422, `${url}?${queryString}`)
      assert.equal(response.json().code, 'invalid_query')
    }
  }

  const badCursor = await apiGet('/api/admin/ad-requests?mode=cursor&cursor=not-a-cursor', adminCookie)
  assert.equal(badCursor.statusCode, 422)
  assert.equal(badCursor.json().code, 'invalid_cursor')
})

test('public job/classified lists carry a short summary, details keep the full text', async () => {
  const longJob = `${'شرح کامل موقعیت شغلی '.repeat(60)}پایان متن`
  const longClassified = `${'توضیحات کامل آگهی متفرقه '.repeat(60)}پایان متن`

  await query('UPDATE job_ads SET description = $1 WHERE id = $2', [longJob, seeded.jobs[0]])
  await query('UPDATE classified_ads SET description = $1 WHERE id = $2', [
    longClassified,
    seeded.classifieds[0],
  ])

  const lists = [
    { url: `/api/jobs?category=${PREFIX}&limit=50`, id: seeded.jobs[0], text: longJob },
    {
      url: `/api/classifieds?category=${PREFIX}&limit=50`,
      id: seeded.classifieds[0],
      text: longClassified,
    },
  ]

  for (const { url, id, text } of lists) {
    const response = await apiGet(url)
    assert.equal(response.statusCode, 200, response.body)
    const item = response.json().items.find((row) => String(row.id) === String(id))
    assert.ok(item, `${url}: ردیف آزمون در فهرست نیست`)

    // متن کامل ۱۲۰۰ نویسه‌ای نباید در پاسخ فهرست باشد.
    assert.equal(item.description, undefined, `${url}: description نباید در فهرست بیاید`)
    assert.equal(typeof item.summary, 'string', `${url}: summary باید رشته باشد`)
    assert.ok(item.summary.length <= 161, `${url}: summary باید ~۱۶۰ نویسه باشد (${item.summary.length})`)
    assert.ok(item.summary.endsWith('…'), `${url}: summary باید با … تمام شود`)

    // برش روی مرز واژه، نه وسط واژه.
    const cut = item.summary.slice(0, -1)
    assert.ok(text.startsWith(cut), `${url}: summary پیشوند متن اصلی نیست`)
    assert.equal(text[cut.length], ' ', `${url}: برش روی مرز واژه نیست`)
  }

  // صفحهٔ جزئیات همان ردیف‌ها متن کامل را می‌برد، نه summary.
  const jobDetail = await apiGet(`/api/jobs/${seeded.jobs[0]}`)
  assert.equal(jobDetail.statusCode, 200, jobDetail.body)
  assert.equal(jobDetail.json().description, longJob)
  assert.equal(jobDetail.json().summary, undefined)

  const classifiedDetail = await apiGet(`/api/classifieds/${seeded.classifieds[0]}`)
  assert.equal(classifiedDetail.statusCode, 200, classifiedDetail.body)
  assert.equal(classifiedDetail.json().description, longClassified)
  assert.equal(classifiedDetail.json().summary, undefined)
})

test('public job/classified search filters server-side and keeps cursor + summary contract', async () => {
  const token = `srch${runId}`
  await query('UPDATE job_ads SET title = $1, description = $2 WHERE id = $3', [
    `${token} nurse`,
    'کار در بیمارستان با تیم فارسی‌زبان',
    seeded.jobs[0],
  ])
  await query('UPDATE classified_ads SET title = $1, description = $2 WHERE id = $3', [
    `${token} bicycle`,
    'دوچرخه دست‌دوم سالم',
    seeded.classifieds[0],
  ])

  // بر اساس عنوان (ILIKE؛ ایندکس trgm) — و پاسخ همچنان summary-only است.
  const jobHit = await apiGet(`/api/jobs?q=${token}`)
  assert.equal(jobHit.statusCode, 200, jobHit.body)
  assert.equal(jobHit.json().items.length, 1)
  const job = jobHit.json().items[0]
  assert.equal(String(job.id), seeded.jobs[0])
  assert.equal(job.description, undefined, 'پاسخ جست‌وجو نباید متن کامل ببرد')
  assert.equal(typeof job.summary, 'string')
  assert.ok(job.summary.includes('بیمارستان'))

  // بر اساس متن (search_vector؛ کلمهٔ کامل) — همان ردیف پیدا می‌شود.
  const byText = await apiGet(`/api/jobs?q=${encodeURIComponent('بیمارستان')}`)
  assert.equal(byText.statusCode, 200, byText.body)
  assert.ok(
    byText.json().items.some((row) => String(row.id) === seeded.jobs[0]),
    'جست‌وجو در متن آگهی کار نکرد',
  )

  const miss = await apiGet(`/api/jobs?q=${token}zzz`)
  assert.equal(miss.statusCode, 200, miss.body)
  assert.equal(miss.json().items.length, 0)

  // q + category با هم.
  const combined = await apiGet(`/api/jobs?q=${token}&category=${PREFIX}`)
  assert.equal(combined.statusCode, 200, combined.body)
  assert.equal(combined.json().items.length, 1)
  const wrongCategory = await apiGet(`/api/jobs?q=${token}&category=no-such-category`)
  assert.equal(wrongCategory.json().items.length, 0)

  // صفحه‌بندی keyset داخل نتیجهٔ جست‌وجو: بدون تکرار ردیف.
  const firstPage = await apiGet(`/api/jobs?q=${encodeURIComponent('توضیح')}&limit=2`)
  assert.equal(firstPage.statusCode, 200, firstPage.body)
  assert.equal(firstPage.json().hasMore, true)
  const secondPage = await apiGet(
    `/api/jobs?q=${encodeURIComponent('توضیح')}&limit=2&cursor=${encodeURIComponent(firstPage.json().nextCursor)}`,
  )
  assert.equal(secondPage.statusCode, 200, secondPage.body)
  const ids = [...firstPage.json().items, ...secondPage.json().items].map((row) => String(row.id))
  assert.equal(new Set(ids).size, ids.length, 'صفحه‌های جست‌وجو ردیف تکراری دارند')

  // classifieds: عنوان و متن.
  const classifiedHit = await apiGet(`/api/classifieds?q=${token}`)
  assert.equal(classifiedHit.statusCode, 200, classifiedHit.body)
  assert.equal(classifiedHit.json().items.length, 1)
  assert.equal(String(classifiedHit.json().items[0].id), seeded.classifieds[0])
  assert.equal(classifiedHit.json().items[0].description, undefined)

  const classifiedByText = await apiGet(`/api/classifieds?q=${encodeURIComponent('دوچرخه')}`)
  assert.ok(
    classifiedByText.json().items.some((row) => String(row.id) === seeded.classifieds[0]),
    'جست‌وجو در متن آگهی متفرقه کار نکرد',
  )

  // اعتبارسنجی: کمتر از ۲ نویسه یا بیشتر از ۶۴ نویسه → ۴۲۲ با فیلد q.
  const short = await apiGet('/api/jobs?q=a')
  assert.equal(short.statusCode, 422)
  assert.equal(short.json().code, 'invalid_query')
  assert.ok(short.json().fields.q)

  const tooLong = await apiGet(`/api/classifieds?q=${'x'.repeat(65)}`)
  assert.equal(tooLong.statusCode, 422)
  assert.ok(tooLong.json().fields.q)

  // q خالی مثل «نیامده» رفتار می‌کند.
  const empty = await apiGet('/api/jobs?q=')
  assert.equal(empty.statusCode, 200, empty.body)
})

test('business list carries only a short intro, the profile keeps the full text', async () => {
  const paragraphs = Array.from(
    { length: 6 },
    (_, i) => `پاراگراف معرفی شمارهٔ ${i} ${'متن کامل معرفی '.repeat(30)}`,
  )
  const full = paragraphs.join('\n\n')
  await query('UPDATE companies SET description = $1 WHERE id = $2', [full, seeded.businesses[0]])

  const list = await apiGet(`/api/businesses?category=${PREFIX}`)
  assert.equal(list.statusCode, 200, list.body)
  const item = list.json().items.find((row) => String(row.id) === seeded.businesses[0])
  assert.ok(item, 'کسب‌وکار آزمون در فهرست نیست')

  const intro = (item.description ?? []).join(' ')
  assert.ok(intro.length <= 240, `فهرست باید فقط برش کوتاه ببرد (${intro.length} نویسه)`)
  assert.equal(item.description.length, 1, 'فهرست نباید همهٔ پاراگراف‌ها را بفرستد')

  const detail = await apiGet(`/api/businesses/${seeded.businesses[0]}`)
  assert.equal(detail.statusCode, 200, detail.body)
  assert.equal(detail.json().description.length, paragraphs.length, 'پروفایل باید همهٔ پاراگراف‌ها را ببرد')
  assert.ok(detail.json().description[0].startsWith('پاراگراف معرفی شمارهٔ 0'))
})

test('business directory search matches name, tagline and description', async () => {
  const token = `bizsrch${runId}`
  await query('UPDATE companies SET name = $1, tagline = $2, description = $3 WHERE id = $4', [
    `${token} name`,
    `tag${runId} تگ‌لاین`,
    'متن معرفی رستوران ایرانی در استکهلم',
    seeded.businesses[0],
  ])
  await query('UPDATE companies SET tagline = $1 WHERE id = $2', [
    `tag${runId} خدمات`,
    seeded.businesses[1],
  ])
  await query('UPDATE companies SET description = $1 WHERE id = $2', [
    `متن معرفی با عبارت desc${runId} برای جست‌وجو`,
    seeded.businesses[2],
  ])

  const byName = await apiGet(`/api/businesses?q=${token}`)
  assert.equal(byName.statusCode, 200, byName.body)
  assert.equal(byName.json().items.length, 1)
  assert.equal(String(byName.json().items[0].id), seeded.businesses[0])

  const byTagline = await apiGet(`/api/businesses?q=${encodeURIComponent(`tag${runId}`)}`)
  assert.equal(byTagline.statusCode, 200, byTagline.body)
  const taglineIds = byTagline.json().items.map((row) => String(row.id))
  assert.ok(taglineIds.includes(seeded.businesses[0]), 'تگ‌لاین ردیف اول پیدا نشد')
  assert.ok(taglineIds.includes(seeded.businesses[1]), 'تگ‌لاین ردیف دوم پیدا نشد')

  const byDescription = await apiGet(`/api/businesses?q=${encodeURIComponent(`desc${runId}`)}`)
  assert.equal(byDescription.statusCode, 200, byDescription.body)
  assert.equal(byDescription.json().items.length, 1)
  assert.equal(String(byDescription.json().items[0].id), seeded.businesses[2])

  const combined = await apiGet(`/api/businesses?q=${token}&category=${PREFIX}`)
  assert.equal(combined.statusCode, 200, combined.body)
  assert.equal(combined.json().items.length, 1, 'q و category باید با هم اعمال شوند')
  const wrongCategory = await apiGet(`/api/businesses?q=${token}&category=no-such-category`)
  assert.equal(wrongCategory.json().items.length, 0)

  const miss = await apiGet(`/api/businesses?q=${token}zzz`)
  assert.equal(miss.statusCode, 200, miss.body)
  assert.equal(miss.json().items.length, 0)

  // فهرست نتیجه هنوز فقط برش کوتاه متن معرفی را می‌برد.
  const intro = (byName.json().items[0].description ?? []).join(' ')
  assert.ok(intro.length <= 240)

  // اعتبارسنجی q مثل سایر فهرست‌ها.
  const short = await apiGet('/api/businesses?q=a')
  assert.equal(short.statusCode, 422)
  assert.equal(short.json().code, 'invalid_query')
  assert.ok(short.json().fields.q)
})

test('business directory walks 5+ cursor pages at limit=20 with q and category, no gaps or repeats', async () => {
  const token = `${PREFIX}-deep`
  const deepIds = []
  for (let i = 0; i < 105; i += 1) {
    const { rows } = await query(
      `INSERT INTO companies
         (slug, name, tagline, description, category_id, is_published, published_at)
       VALUES ($1, $2, $3, $4,
               (SELECT id FROM business_categories WHERE slug = $5),
               true, $6::timestamptz)
       RETURNING id`,
      [
        `${token}-${i}`,
        // نشانگر یکتا در نام تا qِ این تست فقط همین ردیف‌های تازه را بگیرد
        // (تست‌های قبلی نام ردیف‌های seed را عوض کرده‌اند).
        `کسب‌وکار ${token} شمارهٔ ${i}`,
        `تگ‌لاین آزمون ${i}`,
        `متن معرفی کسب‌وکار عمیق ${i} در استکهلم`,
        PREFIX,
        new Date(Date.UTC(2021, 0, 1, 0, i)).toISOString(),
      ],
    )
    deepIds.push(String(rows[0].id))
  }

  const expected = new Set(deepIds)
  const seen = new Set()
  let cursor = null
  let pages = 0

  do {
    const queryString = cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
    const response = await apiGet(
      `/api/businesses?category=${PREFIX}&q=${encodeURIComponent(token)}&limit=20${queryString}`,
    )
    assert.equal(response.statusCode, 200, response.body)
    const page = response.json()
    assert.equal(page.limit, 20)
    assert.equal(page.offset, undefined)
    assert.equal(page.total, undefined)
    assert.ok(page.items.length <= 20)
    assert.ok(page.items.length > 0, `صفحهٔ ${pages + 1} خالی برگشت در حالی که هنوز ردیف هست`)

    for (const item of page.items) {
      const id = String(item.id)
      assert.ok(!seen.has(id), `ردیف ${id} در صفحهٔ ${pages + 1} تکرار شد`)
      seen.add(id)
    }

    pages += 1
    cursor = page.nextCursor
  } while (cursor)

  assert.ok(pages >= 5, `حداقل ۵ صفحه انتظار می‌رفت؛ ${pages} صفحه آمد`)
  assert.equal(seen.size, expected.size, 'تعداد ردیف‌های دیده‌شده با انتظار یکی نیست')
  for (const id of expected) assert.ok(seen.has(id), `ردیف ${id} در پیمایش جا افتاد`)

  // صفحهٔ ۵۰تایی هم همان‌طور کار می‌کند و دارد/ندارد را درست می‌گوید.
  const fifty = await apiGet(`/api/businesses?category=${PREFIX}&limit=50`)
  assert.equal(fifty.statusCode, 200, fifty.body)
  assert.equal(fifty.json().items.length, 50)
  assert.equal(fifty.json().hasMore, true)
})

test('a decodable but malformed cursor or invalid limit on /businesses is a clean 4xx', async () => {
  const cursors = [
    'not-a-cursor',
    Buffer.from('not-a-cursor', 'utf8').toString('base64url'),
    Buffer.from('2020-01-01T00:00:00Z', 'utf8').toString('base64url'), // id ندارد
    Buffer.from('x|1', 'utf8').toString('base64url'),
    Buffer.from('2020-01-01T00:00:00Z|999999999999999999999', 'utf8').toString('base64url'),
  ]
  for (const cursor of cursors) {
    const response = await apiGet(`/api/businesses?cursor=${encodeURIComponent(cursor)}`)
    assert.equal(response.statusCode, 422, `cursor=${cursor} → ${response.statusCode} ${response.body}`)
    assert.equal(response.json().code, 'invalid_cursor')
  }

  for (const limit of ['0', '101', 'abc', '-5', '2.5']) {
    const response = await apiGet(`/api/businesses?limit=${limit}`)
    assert.equal(response.statusCode, 422, `limit=${limit}`)
    assert.equal(response.json().code, 'invalid_query')
  }

  const offset = await apiGet('/api/businesses?offset=40')
  assert.equal(offset.statusCode, 422)
  assert.equal(offset.json().code, 'invalid_query')
})
