import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// مدیریت آگهی‌های متفرقه: مدیر باید بتواند آگهی بسازد، ویرایش کند و حذف کند و
// همان ردیف دقیقاً در /api/classifieds دیده شود. ساختار عمومی (slug/دسته/شهر/
// قیمت) و صفحه‌بندی ۱۰تایی هم از مسیر واقعی API بررسی می‌شوند.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `cls-admin-${runId}@example.test`
const MODERATOR_EMAIL = `cls-mod-${runId}@example.test`
const MEMBER_EMAIL = `cls-member-${runId}@example.test`
const PASSWORD = 'Classifieds123'
const SLUG_PREFIX = `classifieds-test-${runId}`

let app
let adminCookie
let moderatorCookie
let memberCookie
const createdIds = []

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

async function signup(email, displayName, role) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.141',
    payload: { displayName, email, password: PASSWORD },
  })
  assert.equal(response.statusCode, 201, response.body)
  if (role !== 'member') await query('UPDATE users SET role = $1 WHERE email = $2', [role, email])
  return cookieOf(response)
}

function classifiedValues(overrides = {}) {
  return {
    title: `آگهی متفرقه آزمون ${runId}`,
    slug: '',
    categorySlug: 'housing',
    citySlug: 'stockholm',
    description: 'پاراگراف اول آگهی.\n\nپاراگراف دوم آگهی.',
    priceType: 'fixed',
    priceAmount: 12000,
    currency: 'SEK',
    contactName: 'آزمون تماس',
    contactEmail: `cls-${runId}@example.test`,
    contactPhone: null,
    status: 'active',
    publishedAt: null,
    expiresAt: null,
    ...overrides,
  }
}

async function createClassified(overrides = {}) {
  const response = await api('POST', '/admin/classifieds', {
    body: classifiedValues(overrides),
    cookie: adminCookie,
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  createdIds.push(response.body.id)
  return response.body
}

before(async () => {
  app = await buildApp({ logger: false })
  adminCookie = await signup(ADMIN_EMAIL, 'مدیر آگهی آزمون', 'admin')
  moderatorCookie = await signup(MODERATOR_EMAIL, 'ناظر آگهی آزمون', 'moderator')
  memberCookie = await signup(MEMBER_EMAIL, 'کاربر آگهی آزمون', 'member')
})

after(async () => {
  // audit حذف نمی‌شود تا زنجیره hash نشکند.
  if (createdIds.length) {
    await query('DELETE FROM classified_ads WHERE id = ANY($1::bigint[])', [createdIds])
  }
  await query('DELETE FROM classified_ads WHERE slug LIKE $1', [`${SLUG_PREFIX}%`])
  await query('DELETE FROM users WHERE email = ANY($1)', [
    [ADMIN_EMAIL, MODERATOR_EMAIL, MEMBER_EMAIL],
  ])
  await app.close()
  await closePool()
})

test('classified management is closed to guests, members and moderators', async () => {
  const anonymous = await api('GET', '/admin/classifieds')
  assert.equal(anonymous.status, 401)

  const member = await api('GET', '/admin/classifieds', { cookie: memberCookie })
  assert.equal(member.status, 403)
  assert.equal(member.body.code, 'forbidden')

  const moderator = await api('POST', '/admin/classifieds', {
    body: classifiedValues({ status: 'draft' }),
    cookie: moderatorCookie,
  })
  assert.equal(moderator.status, 403)
})

test('an admin creates a classified and the public page reads the same structure', async () => {
  const created = await createClassified({
    title: `آپارتمان آزمون ${runId}`,
    slug: `${SLUG_PREFIX}-published`,
  })

  assert.equal(created.status, 'active')
  assert.equal(created.categorySlug, 'housing')
  assert.equal(created.citySlug, 'stockholm')
  assert.equal(created.priceType, 'fixed')
  assert.equal(created.priceAmount, 12000)
  assert.ok(created.publishedAt, 'تاریخ انتشار ثبت شد')

  const detail = await api('GET', `/api/classifieds/${SLUG_PREFIX}-published`)
  assert.equal(detail.status, 200, JSON.stringify(detail.body))
  assert.equal(detail.body.slug, `${SLUG_PREFIX}-published`)
  assert.equal(detail.body.title, `آپارتمان آزمون ${runId}`)
  assert.equal(detail.body.category, 'housing')
  assert.equal(detail.body.city, 'stockholm')
  assert.equal(detail.body.description, 'پاراگراف اول آگهی.\n\nپاراگراف دوم آگهی.')
  assert.match(detail.body.price, /کرون/)
  assert.equal(detail.body.imageUrl, undefined, 'آگهی تصویر ندارد')
})

test('the public classified list serves ten items per page', async () => {
  for (let index = 1; index <= 11; index += 1) {
    await createClassified({
      title: `آگهی صفحه‌بندی ${index} ${runId}`,
      slug: `${SLUG_PREFIX}-page-${index}`,
    })
  }

  const firstPage = await api('GET', '/api/classifieds?limit=10')
  assert.equal(firstPage.status, 200, JSON.stringify(firstPage.body))
  assert.equal(firstPage.body.items.length, 10, 'هر صفحه دقیقاً ۱۰ آگهی دارد')
  assert.equal(firstPage.body.limit, 10)
  assert.equal(firstPage.body.hasMore, true)
  assert.equal(firstPage.body.total, undefined, 'فهرست عمومی شمارش کل برنمی‌گرداند')

  const secondPage = await api(
    'GET',
    `/api/classifieds?limit=10&cursor=${encodeURIComponent(firstPage.body.nextCursor)}`,
  )
  assert.equal(secondPage.status, 200)
  assert.ok(secondPage.body.items.length >= 1)
  assert.ok(
    !secondPage.body.items.some((item) => item.id === firstPage.body.items[0].id),
    'صفحه دوم با صفحه اول هم‌پوشانی ندارد',
  )
})

test('an admin edits a published classified and can pull it back to draft', async () => {
  const created = await createClassified({ slug: `${SLUG_PREFIX}-edit` })

  const updated = await api('PATCH', `/admin/classifieds/${created.id}`, {
    body: { title: `عنوان ویرایش‌شده ${runId}`, status: 'draft' },
    cookie: adminCookie,
  })
  assert.equal(updated.status, 200, JSON.stringify(updated.body))
  assert.equal(updated.body.title, `عنوان ویرایش‌شده ${runId}`)
  assert.equal(updated.body.status, 'draft')
  assert.equal(updated.body.description, 'پاراگراف اول آگهی.\n\nپاراگراف دوم آگهی.')
  assert.equal(updated.body.priceAmount, 12000)

  const publicDetail = await api('GET', `/api/classifieds/${SLUG_PREFIX}-edit`)
  assert.equal(publicDetail.status, 404, 'پیش‌نویس در سایت دیده نمی‌شود')

  const other = await createClassified({ slug: `${SLUG_PREFIX}-other` })
  const conflict = await api('PATCH', `/admin/classifieds/${created.id}`, {
    body: { slug: other.slug },
    cookie: adminCookie,
  })
  assert.equal(conflict.status, 422)
  assert.ok(conflict.body.fields.slug)

  const regenerated = await api('PATCH', `/admin/classifieds/${created.id}`, {
    body: { slug: '' },
    cookie: adminCookie,
  })
  assert.equal(regenerated.status, 200, JSON.stringify(regenerated.body))
  assert.match(regenerated.body.slug, /^[a-z0-9]+(-[a-z0-9]+)*$/)
})

test('invalid classified payloads are rejected with field errors', async () => {
  const noContact = await api('POST', '/admin/classifieds', {
    body: classifiedValues({
      slug: `${SLUG_PREFIX}-no-contact`,
      contactEmail: null,
      contactPhone: null,
    }),
    cookie: adminCookie,
  })
  assert.equal(noContact.status, 422)
  assert.equal(noContact.body.code, 'validation_failed')
  assert.ok(noContact.body.fields.contactEmail)

  const priceWithoutAmount = await api('POST', '/admin/classifieds', {
    body: classifiedValues({ slug: `${SLUG_PREFIX}-no-price`, priceAmount: null }),
    cookie: adminCookie,
  })
  assert.equal(priceWithoutAmount.status, 422)
  assert.ok(priceWithoutAmount.body.fields.priceAmount)

  const unknownCategory = await api('POST', '/admin/classifieds', {
    body: classifiedValues({ slug: `${SLUG_PREFIX}-bad-category`, categorySlug: 'nope' }),
    cookie: adminCookie,
  })
  assert.equal(unknownCategory.status, 422)
  assert.ok(unknownCategory.body.fields.categorySlug)

  const duplicateSlug = await api('POST', '/admin/classifieds', {
    body: classifiedValues({ slug: `${SLUG_PREFIX}-published` }),
    cookie: adminCookie,
  })
  assert.equal(duplicateSlug.status, 422)
  assert.ok(duplicateSlug.body.fields.slug)
})

test('an auto-generated slug is created when the form leaves it empty', async () => {
  const created = await createClassified({
    title: `Generated ad ${runId}`,
    slug: '',
    status: 'draft',
  })
  assert.equal(created.slug, `generated-ad-${runId}`)

  const duplicate = await createClassified({
    title: `Generated ad ${runId}`,
    slug: '',
    status: 'draft',
  })
  assert.equal(duplicate.slug, `generated-ad-${runId}-2`, 'نشانی تکراری پسوند عددی می‌گیرد')
})

test('classified options and the admin list filter by query, category and status', async () => {
  const created = await createClassified({
    title: `Filter classified ${runId}`,
    slug: `${SLUG_PREFIX}-filter`,
    status: 'draft',
  })

  const options = await api('GET', '/admin/classifieds-options', { cookie: adminCookie })
  assert.equal(options.status, 200)
  assert.ok(options.body.categories.some((item) => item.slug === 'housing'))
  assert.ok(options.body.cities.some((item) => item.slug === 'stockholm'))

  const all = await api('GET', `/admin/classifieds?q=${SLUG_PREFIX}-filter&limit=10`, {
    cookie: adminCookie,
  })
  assert.equal(all.status, 200)
  assert.deepEqual(all.body.items.map((item) => item.id), [created.id])
  assert.equal(all.body.total, 1)

  const byCategory = await api(
    'GET',
    `/admin/classifieds?q=${SLUG_PREFIX}-filter&category=housing&status=draft&limit=5&offset=0`,
    { cookie: adminCookie },
  )
  assert.equal(byCategory.status, 200)
  assert.equal(byCategory.body.items.length, 1)

  const empty = await api('GET', `/admin/classifieds?q=${SLUG_PREFIX}-filter&status=rejected`, {
    cookie: adminCookie,
  })
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.body.items, [])

  const invalid = await api('GET', '/admin/classifieds?limit=0', { cookie: adminCookie })
  assert.equal(invalid.status, 422)
  assert.ok(invalid.body.fields.limit)
})

test('classified patch enforces price/date rules and unknown ids are 404', async () => {
  const created = await createClassified({ slug: `${SLUG_PREFIX}-rules`, status: 'draft' })

  const noPrice = await api('PATCH', `/admin/classifieds/${created.id}`, {
    body: { priceType: 'fixed', priceAmount: null },
    cookie: adminCookie,
  })
  assert.equal(noPrice.status, 422)
  assert.ok(noPrice.body.fields.priceAmount)

  const badDates = await api('PATCH', `/admin/classifieds/${created.id}`, {
    body: {
      status: 'active',
      publishedAt: '2026-05-01T00:00:00.000Z',
      expiresAt: '2026-04-01T00:00:00.000Z',
    },
    cookie: adminCookie,
  })
  assert.equal(badDates.status, 422)
  assert.ok(badDates.body.fields.expiresAt)

  const noContact = await api('PATCH', `/admin/classifieds/${created.id}`, {
    body: { status: 'active', contactEmail: null, contactPhone: null },
    cookie: adminCookie,
  })
  assert.equal(noContact.status, 422)
  assert.ok(noContact.body.fields.contactEmail)

  const missing = await api('PATCH', '/admin/classifieds/999999999', {
    body: { title: 'missing classified' },
    cookie: adminCookie,
  })
  assert.equal(missing.status, 404)

  const badId = await api('PATCH', '/admin/classifieds/not-a-number', {
    body: {},
    cookie: adminCookie,
  })
  assert.equal(badId.status, 404)
})

test('an admin deletes a classified and it disappears from the public page', async () => {
  const created = await createClassified({ slug: `${SLUG_PREFIX}-delete` })

  const deleted = await api('DELETE', `/admin/classifieds/${created.id}`, { cookie: adminCookie })
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
  assert.equal(deleted.body.ok, true)

  const publicDetail = await api('GET', `/api/classifieds/${SLUG_PREFIX}-delete`)
  assert.equal(publicDetail.status, 404)

  const { rows } = await query('SELECT 1 FROM classified_ads WHERE id = $1', [created.id])
  assert.equal(rows.length, 0, 'ردیف از دیتابیس حذف شد')

  const again = await api('DELETE', `/admin/classifieds/${created.id}`, { cookie: adminCookie })
  assert.equal(again.status, 404)
})
