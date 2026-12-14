import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// تاریخچهٔ اسلاگ: slug خبر و کسب‌وکار در پنل قابل ویرایش است. اگر نشانی قبلی
// ۴۰۴ شود، همهٔ بک‌لینک‌ها و نتیجه‌های ایندکس‌شدهٔ گوگل اعتبارشان را برای همیشه
// از دست می‌دهند. قرارداد: نشانی قدیمی ۴۰۴ با کد `moved` و `details.movedTo`
// (مسیر فعلی) برمی‌گرداند؛ لایهٔ HTML/SSR از همان ۳۰۱ می‌سازد.
//
// این تست زنجیرهٔ کامل را روی API واقعی می‌سنجد: تغییر slug، ریدایرکت یک‌پله،
// برگشت به نشانی قبلی (بدون حلقه)، و اینکه محتوای آرشیو/پیش‌نویس ریدایرکت
// نمی‌شود (ریدایرکت به صفحهٔ ناموجود بدتر از ۴۰۴ است).

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `slug-admin-${runId}@example.test`
const PASSWORD = 'SlugAdmin123'
const SLUG_PREFIX = `slug-test-${runId}`

let app
let adminCookie
let categoryId
let newsId
let businessId

async function api(method, url, { body, cookie } = {}) {
  const fullUrl = url.startsWith('/api/') ? url : `/api${url}`
  const response = await app.inject({
    method,
    url: fullUrl,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.140',
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })

  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed, headers: response.headers }
}

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

function newsPayload(slug, overrides = {}) {
  return {
    title: `خبر آزمون اسلاگ ${runId}`,
    slug,
    categorySlug: 'migration',
    sourceSlug: 'migrationsverket',
    sourceUrl: 'https://www.migrationsverket.se',
    summary: 'خلاصهٔ آزمون تاریخچهٔ اسلاگ',
    body: 'پاراگراف اول.\n\nپاراگراف دوم.',
    readingTime: 2,
    status: 'published',
    publishedAt: null,
    ...overrides,
  }
}

before(async () => {
  app = await buildApp({ logger: false })
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.141',
    payload: { displayName: 'مدیر اسلاگ آزمون', email: ADMIN_EMAIL, password: PASSWORD },
  })
  assert.equal(response.statusCode, 201, response.body)
  await query('UPDATE users SET role = $1 WHERE email = $2', ['admin', ADMIN_EMAIL])
  adminCookie = cookieOf(response)

  const { rows } = await query('SELECT id FROM business_categories ORDER BY id LIMIT 1')
  categoryId = rows[0]?.id ?? null
})

after(async () => {
  // audit حذف نمی‌شود تا زنجیرهٔ hash نشکند؛ تاریخچه با CASCADE می‌رود.
  if (newsId) await query('DELETE FROM news_articles WHERE id = $1', [newsId])
  if (businessId) await query('DELETE FROM companies WHERE id = $1', [businessId])
  await query('DELETE FROM news_articles WHERE slug LIKE $1', [`${SLUG_PREFIX}%`])
  await query('DELETE FROM companies WHERE slug LIKE $1', [`${SLUG_PREFIX}%`])
  await query('DELETE FROM users WHERE email = $1', [ADMIN_EMAIL])
  await app.close()
  await closePool()
})

test('تغییر slug خبر: نشانی قدیمی به نشانی فعلی اشاره می‌کند', async () => {
  const first = `${SLUG_PREFIX}-news-a`
  const second = `${SLUG_PREFIX}-news-b`

  const created = await api('POST', '/admin/news', { body: newsPayload(first), cookie: adminCookie })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  newsId = created.body.id

  const renamed = await api('PATCH', `/admin/news/${newsId}`, {
    body: { slug: second },
    cookie: adminCookie,
  })
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body))
  assert.equal(renamed.body.slug, second)

  const old = await api('GET', `/api/news/${first}`)
  assert.equal(old.status, 404)
  assert.equal(old.body.code, 'moved')
  assert.equal(old.body.details.movedTo, `/news/${second}`)

  const current = await api('GET', `/api/news/${second}`)
  assert.equal(current.status, 200)
  assert.equal(current.body.slug, second)

  // برگشت به نشانی قبلی نباید حلقه بسازد: ردیف تاریخچهٔ همان نشانی پاک می‌شود.
  const reverted = await api('PATCH', `/admin/news/${newsId}`, {
    body: { slug: first },
    cookie: adminCookie,
  })
  assert.equal(reverted.status, 200, JSON.stringify(reverted.body))

  const back = await api('GET', `/api/news/${first}`)
  assert.equal(back.status, 200)
  assert.equal(back.body.slug, first)

  const previous = await api('GET', `/api/news/${second}`)
  assert.equal(previous.status, 404)
  assert.equal(previous.body.code, 'moved')
  assert.equal(previous.body.details.movedTo, `/news/${first}`)
})

test('خبر آرشیوشده ریدایرکت نمی‌شود (۴۰۴ ساده)', async () => {
  const archived = await api('PATCH', `/admin/news/${newsId}`, {
    body: { status: 'archived' },
    cookie: adminCookie,
  })
  assert.equal(archived.status, 200, JSON.stringify(archived.body))

  const old = await api('GET', `/api/news/${SLUG_PREFIX}-news-b`)
  assert.equal(old.status, 404)
  assert.equal(old.body.code, 'not_found')
  assert.equal(old.body.details, undefined)

  // و خود خبر هم از ویو عمومی بیرون است.
  const current = await api('GET', `/api/news/${SLUG_PREFIX}-news-a`)
  assert.equal(current.status, 404)
  assert.equal(current.body.code, 'not_found')
})

test('نشانی ناشناخته هیچ سرنخی برای ریدایرکت نمی‌دهد', async () => {
  const missing = await api('GET', `/api/news/${SLUG_PREFIX}-never-existed`)
  assert.equal(missing.status, 404)
  assert.equal(missing.body.code, 'not_found')
  assert.equal(missing.body.details, undefined)
})

test('تغییر slug کسب‌وکار: همان قاعدهٔ ۳۰۱', async () => {
  assert.ok(categoryId, 'دستهٔ کسب‌وکار در دیتابیس آزمون هست')
  const first = `${SLUG_PREFIX}-biz-a`
  const second = `${SLUG_PREFIX}-biz-b`

  const created = await api('POST', '/admin/businesses', {
    cookie: adminCookie,
    body: {
      name: `کسب‌وکار آزمون اسلاگ ${runId}`,
      slug: first,
      categoryId: String(categoryId),
      cityId: null,
      tagline: 'معرفی کوتاه',
      description: 'متن معرفی آزمون برای پروفایل کسب‌وکار.',
      isPublished: true,
    },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  businessId = created.body.id

  const renamed = await api('PATCH', `/admin/businesses/${businessId}`, {
    body: { slug: second },
    cookie: adminCookie,
  })
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body))

  const old = await api('GET', `/api/businesses/${first}`)
  assert.equal(old.status, 404)
  assert.equal(old.body.code, 'moved')
  assert.equal(old.body.details.movedTo, `/businesses/${second}`)

  const current = await api('GET', `/api/businesses/${second}`)
  assert.equal(current.status, 200)
  assert.equal(current.body.slug, second)

  // شناسهٔ عددی همیشه معتبر است و ریدایرکت لازم ندارد.
  const byId = await api('GET', `/api/businesses/${businessId}`)
  assert.equal(byId.status, 200)

  // پیش‌نویس‌شدن: نشانی قدیمی دیگر به صفحهٔ موجود اشاره نمی‌کند.
  const unpublished = await api('PATCH', `/admin/businesses/${businessId}`, {
    body: { isPublished: false },
    cookie: adminCookie,
  })
  assert.equal(unpublished.status, 200, JSON.stringify(unpublished.body))

  const gone = await api('GET', `/api/businesses/${first}`)
  assert.equal(gone.status, 404)
  assert.equal(gone.body.code, 'not_found')
  assert.equal(gone.body.details, undefined)
})
