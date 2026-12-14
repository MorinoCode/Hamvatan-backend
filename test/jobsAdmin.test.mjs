import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// مدیریت آگهی‌های کاری: مدیر باید بتواند آگهی بسازد، ویرایش کند و حذف کند و
// همان ردیف دقیقاً در /api/jobs دیده شود. ساختار عمومی (slug/شرکت/دسته/نوع/
// حقوق/شهر) و صفحه‌بندی ۱۰تایی هم از مسیر واقعی API بررسی می‌شوند.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `jobs-admin-${runId}@example.test`
const MODERATOR_EMAIL = `jobs-mod-${runId}@example.test`
const MEMBER_EMAIL = `jobs-member-${runId}@example.test`
const PASSWORD = 'JobsAdmin123'
const SLUG_PREFIX = `jobs-test-${runId}`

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
    remoteAddress: '203.0.113.130',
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
    remoteAddress: '203.0.113.131',
    payload: { displayName, email, password: PASSWORD },
  })
  assert.equal(response.statusCode, 201, response.body)
  if (role !== 'member') await query('UPDATE users SET role = $1 WHERE email = $2', [role, email])
  return cookieOf(response)
}

function jobValues(overrides = {}) {
  return {
    title: `آگهی آزمون ${runId}`,
    slug: '',
    categorySlug: 'it',
    citySlug: 'stockholm',
    employmentType: 'full-time',
    companyName: 'شرکت آزمون',
    description: 'پاراگراف اول آگهی.\n\nپاراگراف دوم آگهی.',
    isRemote: false,
    salaryMin: 30000,
    salaryMax: 45000,
    salaryPeriod: 'month',
    salaryCurrency: 'SEK',
    contactEmail: `jobs-${runId}@example.test`,
    applyUrl: null,
    status: 'active',
    publishedAt: null,
    expiresAt: null,
    ...overrides,
  }
}

async function createJob(overrides = {}) {
  const response = await api('POST', '/admin/jobs', { body: jobValues(overrides), cookie: adminCookie })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  createdIds.push(response.body.id)
  return response.body
}

before(async () => {
  app = await buildApp({ logger: false })
  adminCookie = await signup(ADMIN_EMAIL, 'مدیر شغل آزمون', 'admin')
  moderatorCookie = await signup(MODERATOR_EMAIL, 'ناظر شغل آزمون', 'moderator')
  memberCookie = await signup(MEMBER_EMAIL, 'کاربر شغل آزمون', 'member')
})

after(async () => {
  // audit حذف نمی‌شود تا زنجیره hash نشکند.
  if (createdIds.length) await query('DELETE FROM job_ads WHERE id = ANY($1::bigint[])', [createdIds])
  await query('DELETE FROM job_ads WHERE slug LIKE $1', [`${SLUG_PREFIX}%`])
  await query('DELETE FROM users WHERE email = ANY($1)', [
    [ADMIN_EMAIL, MODERATOR_EMAIL, MEMBER_EMAIL],
  ])
  await app.close()
  await closePool()
})

test('job management is closed to guests, members and moderators', async () => {
  const anonymous = await api('GET', '/admin/jobs')
  assert.equal(anonymous.status, 401)

  const member = await api('GET', '/admin/jobs', { cookie: memberCookie })
  assert.equal(member.status, 403)
  assert.equal(member.body.code, 'forbidden')

  const moderator = await api('POST', '/admin/jobs', {
    body: jobValues({ status: 'draft' }),
    cookie: moderatorCookie,
  })
  assert.equal(moderator.status, 403)
})

test('an admin creates a job and the public page reads the same structure', async () => {
  const created = await createJob({
    title: `برنامه‌نویس آزمون ${runId}`,
    slug: `${SLUG_PREFIX}-published`,
  })

  assert.equal(created.status, 'active')
  assert.equal(created.categorySlug, 'it')
  assert.equal(created.citySlug, 'stockholm')
  assert.equal(created.employmentType, 'full-time')
  assert.ok(created.publishedAt, 'تاریخ انتشار ثبت شد')

  const detail = await api('GET', `/api/jobs/${SLUG_PREFIX}-published`)
  assert.equal(detail.status, 200, JSON.stringify(detail.body))
  assert.equal(detail.body.slug, `${SLUG_PREFIX}-published`)
  assert.equal(detail.body.title, `برنامه‌نویس آزمون ${runId}`)
  assert.equal(detail.body.company, 'شرکت آزمون')
  assert.equal(detail.body.category, 'it')
  assert.equal(detail.body.type, 'full-time')
  assert.equal(detail.body.city, 'stockholm')
  assert.equal(detail.body.description, 'پاراگراف اول آگهی.\n\nپاراگراف دوم آگهی.')
  assert.match(detail.body.salary, /کرون/)
  assert.match(detail.body.salary, /ماه/)
  assert.equal(detail.body.languages, undefined, 'آگهی بدون زبان همان ساختار را دارد')
})

test('the public jobs list serves ten items per page', async () => {
  for (let index = 1; index <= 11; index += 1) {
    await createJob({
      title: `آگهی صفحه‌بندی ${index} ${runId}`,
      slug: `${SLUG_PREFIX}-page-${index}`,
    })
  }

  const firstPage = await api('GET', '/api/jobs?limit=10')
  assert.equal(firstPage.status, 200, JSON.stringify(firstPage.body))
  assert.equal(firstPage.body.items.length, 10, 'هر صفحه دقیقاً ۱۰ آگهی دارد')
  assert.equal(firstPage.body.limit, 10)
  assert.equal(firstPage.body.hasMore, true)
  assert.equal(firstPage.body.total, undefined, 'فهرست عمومی شمارش کل برنمی‌گرداند')

  const secondPage = await api(
    'GET',
    `/api/jobs?limit=10&cursor=${encodeURIComponent(firstPage.body.nextCursor)}`,
  )
  assert.equal(secondPage.status, 200)
  assert.ok(secondPage.body.items.length >= 1)
  assert.ok(
    !secondPage.body.items.some((item) => item.id === firstPage.body.items[0].id),
    'صفحه دوم با صفحه اول هم‌پوشانی ندارد',
  )
})

test('an admin edits a published job and can pull it back to draft', async () => {
  const created = await createJob({ slug: `${SLUG_PREFIX}-edit` })

  const updated = await api('PATCH', `/admin/jobs/${created.id}`, {
    body: { title: `عنوان ویرایش‌شده ${runId}`, status: 'draft' },
    cookie: adminCookie,
  })
  assert.equal(updated.status, 200, JSON.stringify(updated.body))
  assert.equal(updated.body.title, `عنوان ویرایش‌شده ${runId}`)
  assert.equal(updated.body.status, 'draft')
  assert.equal(updated.body.description, 'پاراگراف اول آگهی.\n\nپاراگراف دوم آگهی.')
  assert.equal(updated.body.salaryMin, 30000)

  const publicDetail = await api('GET', `/api/jobs/${SLUG_PREFIX}-edit`)
  assert.equal(publicDetail.status, 404, 'پیش‌نویس در سایت دیده نمی‌شود')

  const other = await createJob({ slug: `${SLUG_PREFIX}-other` })
  const conflict = await api('PATCH', `/admin/jobs/${created.id}`, {
    body: { slug: other.slug },
    cookie: adminCookie,
  })
  assert.equal(conflict.status, 422)
  assert.ok(conflict.body.fields.slug)

  const regenerated = await api('PATCH', `/admin/jobs/${created.id}`, {
    body: { slug: '', citySlug: 'stockholm' },
    cookie: adminCookie,
  })
  assert.equal(regenerated.status, 200, JSON.stringify(regenerated.body))
  assert.match(regenerated.body.slug, /^[a-z0-9]+(-[a-z0-9]+)*$/)
})

test('invalid job payloads are rejected with field errors', async () => {
  const noContact = await api('POST', '/admin/jobs', {
    body: jobValues({ slug: `${SLUG_PREFIX}-no-contact`, contactEmail: '', applyUrl: null }),
    cookie: adminCookie,
  })
  assert.equal(noContact.status, 422)
  assert.equal(noContact.body.code, 'validation_failed')
  assert.ok(noContact.body.fields.contactEmail)

  const badSalary = await api('POST', '/admin/jobs', {
    body: jobValues({ slug: `${SLUG_PREFIX}-bad-salary`, salaryMin: 50000, salaryMax: 100 }),
    cookie: adminCookie,
  })
  assert.equal(badSalary.status, 422)
  assert.ok(badSalary.body.fields.salaryMin)

  const unknownCategory = await api('POST', '/admin/jobs', {
    body: jobValues({ slug: `${SLUG_PREFIX}-bad-category`, categorySlug: 'nope' }),
    cookie: adminCookie,
  })
  assert.equal(unknownCategory.status, 422)
  assert.ok(unknownCategory.body.fields.categorySlug)

  const duplicateSlug = await api('POST', '/admin/jobs', {
    body: jobValues({ slug: `${SLUG_PREFIX}-published` }),
    cookie: adminCookie,
  })
  assert.equal(duplicateSlug.status, 422)
  assert.ok(duplicateSlug.body.fields.slug)
})

test('an auto-generated slug is created when the form leaves it empty', async () => {
  const created = await createJob({
    title: `Generated job ${runId}`,
    slug: '',
    status: 'draft',
    contactEmail: '',
  })
  assert.equal(created.slug, `generated-job-${runId}`)

  const duplicate = await createJob({
    title: `Generated job ${runId}`,
    slug: '',
    status: 'draft',
    contactEmail: '',
  })
  assert.equal(duplicate.slug, `generated-job-${runId}-2`, 'نشانی تکراری پسوند عددی می‌گیرد')
})

test('job options and the admin list filter by query, category and status', async () => {
  const created = await createJob({
    title: `Filter job ${runId}`,
    slug: `${SLUG_PREFIX}-filter`,
    status: 'draft',
  })

  const options = await api('GET', '/admin/jobs-options', { cookie: adminCookie })
  assert.equal(options.status, 200)
  assert.ok(options.body.categories.some((item) => item.slug === 'it'))
  assert.ok(options.body.cities.some((item) => item.slug === 'stockholm'))

  const all = await api('GET', `/admin/jobs?q=${SLUG_PREFIX}-filter&limit=10`, { cookie: adminCookie })
  assert.equal(all.status, 200)
  assert.deepEqual(all.body.items.map((item) => item.id), [created.id])
  assert.equal(all.body.total, 1)
  assert.equal(all.body.offset, 0)

  const byCategory = await api(
    'GET', `/admin/jobs?q=${SLUG_PREFIX}-filter&category=it&status=draft&limit=5&offset=0`,
    { cookie: adminCookie },
  )
  assert.equal(byCategory.status, 200)
  assert.equal(byCategory.body.items.length, 1)

  const empty = await api(`GET`, `/admin/jobs?q=${SLUG_PREFIX}-filter&status=rejected`, {
    cookie: adminCookie,
  })
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.body.items, [])

  const invalid = await api('GET', '/admin/jobs?limit=0', { cookie: adminCookie })
  assert.equal(invalid.status, 422)
  assert.ok(invalid.body.fields.limit)

  const badStatus = await api('GET', '/admin/jobs?status=nope', { cookie: adminCookie })
  assert.equal(badStatus.status, 422)
})

test('job patch rejects inverted expiry and an unknown id', async () => {
  const created = await createJob({ slug: `${SLUG_PREFIX}-dates`, status: 'draft' })
  const invalid = await api('PATCH', `/admin/jobs/${created.id}`, {
    body: {
      status: 'active',
      publishedAt: '2026-05-01T00:00:00.000Z',
      expiresAt: '2026-04-01T00:00:00.000Z',
    },
    cookie: adminCookie,
  })
  assert.equal(invalid.status, 422)
  assert.ok(invalid.body.fields.expiresAt)

  const missing = await api('PATCH', '/admin/jobs/999999999', {
    body: { title: 'missing job' },
    cookie: adminCookie,
  })
  assert.equal(missing.status, 404)

  const badId = await api('PATCH', '/admin/jobs/not-a-number', { body: {}, cookie: adminCookie })
  assert.equal(badId.status, 404)
})

test('an admin deletes a job and it disappears from the public page', async () => {
  const created = await createJob({ slug: `${SLUG_PREFIX}-delete` })

  const deleted = await api('DELETE', `/admin/jobs/${created.id}`, { cookie: adminCookie })
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
  assert.equal(deleted.body.ok, true)

  const publicDetail = await api('GET', `/api/jobs/${SLUG_PREFIX}-delete`)
  assert.equal(publicDetail.status, 404)

  const { rows } = await query('SELECT 1 FROM job_ads WHERE id = $1', [created.id])
  assert.equal(rows.length, 0, 'ردیف از دیتابیس حذف شد')

  const again = await api('DELETE', `/admin/jobs/${created.id}`, { cookie: adminCookie })
  assert.equal(again.status, 404)
})
