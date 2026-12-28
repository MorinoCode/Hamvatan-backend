import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import {
  buildListingPayload,
  emptyListingForm,
} from '../../frontend/src/lib/listingForm.ts'

// درخواست ثبت آگهی کاری از سایت عمومی: مهمان فرم را پر می‌کند، ردیف با وضعیت
// pending_review ذخیره می‌شود و تا تأیید مدیر در /api/jobs دیده نمی‌شود.
// تأیید از صف بازبینی پنل، وضعیت را active می‌کند و آگهی در فهرست می‌آید.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `jobsubmit-admin-${runId}@example.test`
const SUBMITTER_EMAIL = `jobsubmit-submitter-${runId}@example.test`
const MEMBER_EMAIL = `jobsubmit-member-${runId}@example.test`
const CONTACT_EMAIL = `jobsubmit-${runId}@example.test`
const PASSWORD = 'JobSubmit123'

let app
let adminCookie
let submitterCookie
let submitterId

async function api(method, url, { body, cookie, remoteAddress = '203.0.113.150' } = {}) {
  const fullUrl = url.startsWith('/api/') ? url : `/api${url}`
  const response = await app.inject({
    method,
    url: fullUrl,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress,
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

function submission(overrides = {}) {
  return {
    title: `موقعیت عمومی ${runId}`,
    description: 'شرح کامل موقعیت شغلی برای آزمون ثبت عمومی آگهی کاری.',
    categorySlug: 'it',
    citySlug: 'stockholm',
    employmentType: 'full-time',
    companyName: 'Public Submit AB',
    contactEmail: CONTACT_EMAIL,
    applyUrl: `https://example.test/jobs/${runId}`,
    salaryMin: 30000,
    salaryMax: 40000,
    ...overrides,
  }
}

before(async () => {
  app = await buildApp({ logger: false })
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.149',
    payload: { displayName: 'مدیر ثبت عمومی', email: ADMIN_EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query('UPDATE users SET role = $1 WHERE email = $2', ['admin', ADMIN_EMAIL])
  const raw = signup.headers['set-cookie']
  adminCookie = (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
  submitterCookie = await signupUser(SUBMITTER_EMAIL, 'ثبت‌کننده شغل')
  const { rows: submitters } = await query('SELECT id FROM users WHERE email = $1', [SUBMITTER_EMAIL])
  submitterId = submitters[0].id
})

after(async () => {
  await query('DELETE FROM job_ads WHERE contact_email = $1', [CONTACT_EMAIL])
  await query('DELETE FROM users WHERE email = ANY($1::text[])', [[ADMIN_EMAIL, SUBMITTER_EMAIL, MEMBER_EMAIL]])
  await app.close()
  await closePool()
})

async function signupUser(email, displayName) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.148',
    payload: { displayName, email, password: PASSWORD },
  })
  assert.equal(response.statusCode, 201, response.body)
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

test('an authenticated member submits a job ad stored as pending_review while guest gets 401', async () => {
  const guest = await api('POST', '/jobs', { body: submission(), remoteAddress: '203.0.113.147' })
  assert.equal(guest.status, 401)

  const response = await api('POST', '/jobs', { body: submission(), cookie: submitterCookie })
  assert.equal(response.status, 201, JSON.stringify(response.body))

  const receipt = response.body
  assert.equal(receipt.kind, 'job')
  assert.equal(receipt.status, 'pending_review')
  assert.equal(receipt.duplicate, false)
  assert.match(receipt.statusToken, /^[0-9a-f-]{36}$/i)

  const { rows } = await query(
    `SELECT title, status, published_at, user_id, company_name, employment_type,
            contact_email, salary_min, salary_max
       FROM job_ads WHERE public_token = $1`,
    [receipt.statusToken],
  )
  assert.equal(rows.length, 1, 'ردیف در job_ads ذخیره شد')
  assert.equal(rows[0].status, 'pending_review')
  assert.equal(rows[0].published_at, null, 'پیش از تأیید منتشر نمی‌شود')
  assert.equal(String(rows[0].user_id), String(submitterId), 'آگهی به کاربر واردشده متصل می‌شود')
  assert.equal(rows[0].company_name, 'Public Submit AB')
  assert.equal(rows[0].employment_type, 'full_time')

  const listed = await api('GET', '/api/jobs?limit=50')
  assert.equal(
    listed.body.items.some((item) => item.title === submission().title),
    false,
    'آگهی در انتظار بررسی در فهرست عمومی نیست',
  )

  const status = await api('GET', `/api/jobs/status/${receipt.statusToken}`)
  assert.equal(status.status, 200)
  assert.equal(status.body.status, 'pending_review')
  assert.equal(status.headers['cache-control'], 'no-store')
})

test('admin approval publishes the submitted job in the public list', async () => {
  const title = `موقعیت تأییدی ${runId}`
  const created = await api('POST', '/jobs', {
    body: submission({ title }),
    cookie: submitterCookie,
    remoteAddress: '203.0.113.151',
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))

  const approved = await api('POST', `/admin/listings/job/${created.body.id}/approve`, {
    body: { durationDays: 30 },
    cookie: adminCookie,
    remoteAddress: '203.0.113.151',
  })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))
  assert.equal(approved.body.status, 'active')
  assert.ok(approved.body.publishedAt, 'زمان انتشار ثبت شد')

  const listed = await api('GET', '/api/jobs?limit=50')
  const item = listed.body.items.find((entry) => entry.title === title)
  assert.ok(item, 'آگهی تأییدشده در فهرست عمومی دیده می‌شود')
  assert.equal(item.company, 'Public Submit AB')
  assert.equal(item.category, 'it')

  const detail = await api('GET', `/api/jobs/${item.slug}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.body.title, title)

  const status = await api('GET', `/api/jobs/status/${created.body.statusToken}`)
  assert.equal(status.body.status, 'active')
})

test('an optional phone is normalized, shown on the job page and editable with the token', async () => {
  const title = `موقعیت با تلفن ${runId}`
  const created = await api('POST', '/jobs', {
    body: submission({ title, contactPhone: '070-123 45 67' }),
    cookie: submitterCookie,
    remoteAddress: '203.0.113.155',
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))

  const { rows } = await query('SELECT contact_phone FROM job_ads WHERE public_token = $1', [
    created.body.statusToken,
  ])
  assert.equal(rows[0].contact_phone, '+46701234567', 'شماره به E.164 ذخیره شد')

  const approved = await api('POST', `/admin/listings/job/${created.body.id}/approve`, {
    body: { durationDays: 30 },
    cookie: adminCookie,
    remoteAddress: '203.0.113.155',
  })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))

  const listed = await api('GET', '/api/jobs?limit=50')
  const item = listed.body.items.find((entry) => entry.title === title)
  assert.ok(item)
  assert.equal(item.contactPhone, undefined, 'فهرست شمارهٔ تماس را برنمی‌گرداند')

  const detail = await api('GET', `/api/jobs/${item.slug}`)
  assert.equal(detail.body.contactPhone, '+46701234567')
  assert.equal(detail.body.contactEmail, CONTACT_EMAIL)

  const status = await api('GET', `/api/jobs/status/${created.body.statusToken}`)
  assert.equal(status.body.content.contactPhone, '+46701234567')

  const edited = await api('PATCH', `/api/jobs/status/${created.body.statusToken}`, {
    body: { ...status.body.content, contactPhone: '' },
    remoteAddress: '203.0.113.155',
  })
  assert.equal(edited.status, 200, JSON.stringify(edited.body))
  assert.equal(edited.body.content.contactPhone, '', 'تلفن با ویرایش حذف می‌شود')

  const withoutPhone = await api('POST', '/jobs', {
    body: submission({ title: `بدون تلفن ${runId}` }),
    cookie: submitterCookie,
    remoteAddress: '203.0.113.156',
  })
  assert.equal(withoutPhone.status, 201, 'تلفن اختیاری است')

  const badPhone = await api('POST', '/jobs', {
    body: submission({ title: `تلفن نامعتبر ${runId}`, contactPhone: '12' }),
    cookie: submitterCookie,
    remoteAddress: '203.0.113.157',
  })
  assert.equal(badPhone.status, 422)
  assert.ok(badPhone.body.fields.contactPhone)
})

test('submissions validate fields with field-level errors', async () => {
  const badSalary = await api('POST', '/jobs', {
    body: submission({ salaryMin: 50000, salaryMax: 100 }),
    cookie: submitterCookie,
    remoteAddress: '203.0.113.152',
  })
  assert.equal(badSalary.status, 422)
  assert.ok(badSalary.body.fields.salaryMin)

  const badCategory = await api('POST', '/jobs', {
    body: submission({ categorySlug: 'no-such-category' }),
    cookie: submitterCookie,
    remoteAddress: '203.0.113.153',
  })
  assert.equal(badCategory.status, 422)
  assert.ok(badCategory.body.fields.categorySlug)

  const missingEmail = await api('POST', '/jobs', {
    body: submission({ contactEmail: '' }),
    cookie: submitterCookie,
    remoteAddress: '203.0.113.154',
  })
  assert.equal(missingEmail.status, 422)
  assert.ok(missingEmail.body.fields.contactEmail)
})

test('a tampered guest payload cannot publish or claim an author', async () => {
  const { rows: admins } = await query('SELECT id FROM users WHERE email = $1', [ADMIN_EMAIL])
  const adminId = admins[0].id
  const title = `موقعیت دستکاری‌شده ${runId}`
  const future = new Date(Date.now() + 86_400_000).toISOString()

  // شکل واقعی payload فرم عمومی هیچ فیلد ممتازی ندارد؛ حتی اگر بشود، سرور
  // آن‌ها را نادیده می‌گیرد.
  const formPayload = buildListingPayload(
    {
      ...emptyListingForm('job'),
      title,
      description: 'شرح موقعیت برای آزمون دستکاری فیلدهای ممتاز در بدنه.',
      categorySlug: 'it',
      companyName: 'Tamper AB',
      contactEmail: CONTACT_EMAIL,
    },
    null,
  )
  for (const privileged of [
    'status',
    'published_at',
    'publishedAt',
    'user_id',
    'userId',
    'reviewed_at',
    'reviewed_by',
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(formPayload, privileged),
      false,
      `payload فرم فیلد ممتاز «${privileged}» ندارد`,
    )
  }

  const response = await api('POST', '/jobs', {
    body: {
      ...submission({ title }),
      status: 'active',
      published_at: future,
      publishedAt: future,
      user_id: String(adminId),
      userId: String(adminId),
      reviewed_at: future,
      reviewed_by: adminId,
      expires_at: future,
      view_count: 9999,
      slug: 'hacked-slug',
      duplicate_of: null,
    },
    cookie: submitterCookie,
    remoteAddress: '203.0.113.155',
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  assert.equal(response.body.status, 'pending_review', 'وضعیت بدنه نادیده گرفته شد')

  const { rows } = await query(
    `SELECT id, slug, status, published_at, user_id, reviewed_at, reviewed_by,
            expires_at, view_count
       FROM job_ads WHERE public_token = $1`,
    [response.body.statusToken],
  )
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row.status, 'pending_review')
  assert.equal(row.published_at, null, 'تاریخ انتشار بدنه ذخیره نشد')
  assert.equal(String(row.user_id), String(submitterId), 'نویسندهٔ بدنه نادیده گرفته شد')
  assert.notEqual(String(row.user_id), String(adminId))
  assert.equal(row.reviewed_at, null)
  assert.equal(row.reviewed_by, null)
  assert.equal(row.expires_at, null)
  assert.equal(row.view_count, 0)
  assert.notEqual(row.slug, 'hacked-slug', 'اسلاگ بدنه ذخیره نشد')

  // ردیف باید در صف بازبینی پنل باشد، نه در محتوای عمومی.
  const queue = await api(
    'GET',
    `/admin/listings?kind=job&status=pending_review&q=${encodeURIComponent(title)}`,
    { cookie: adminCookie, remoteAddress: '203.0.113.155' },
  )
  assert.equal(queue.status, 200, JSON.stringify(queue.body))
  assert.ok(
    queue.body.items.some(
      (item) => item.kind === 'job' && item.title === title && item.status === 'pending_review',
    ),
    'آگهی دستکاری‌شده در صف بازبینی دیده می‌شود',
  )

  const listed = await api('GET', '/api/jobs?limit=50')
  assert.equal(
    listed.body.items.some((item) => item.title === title),
    false,
    'ردیف دستکاری‌شده در فهرست عمومی نیست',
  )
  const detail = await api('GET', `/api/jobs/${row.slug}`)
  assert.equal(detail.status, 404, 'جزئیات عمومی ردیف منتشرنشده ۴۰۴ است')
  const publicStatus = await api('GET', `/api/jobs/status/${response.body.statusToken}`)
  assert.equal(publicStatus.body.status, 'pending_review')

  // فقط تأیید مدیر آن را منتشر می‌کند.
  const approved = await api('POST', `/admin/listings/job/${row.id}/approve`, {
    body: { durationDays: 7 },
    cookie: adminCookie,
    remoteAddress: '203.0.113.155',
  })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))
  assert.equal(approved.body.status, 'active')

  const afterApproval = await api('GET', '/api/jobs?limit=50')
  assert.ok(
    afterApproval.body.items.some((item) => item.title === title),
    'پس از تأیید مدیر در فهرست عمومی دیده می‌شود',
  )
  assert.equal((await api('GET', `/api/jobs/${row.slug}`)).status, 200)
})

test('an authenticated submission keeps its own identity and still needs approval', async () => {
  const memberCookie = await signupUser(MEMBER_EMAIL, 'عضو ثبت عمومی')
  const { rows: members } = await query('SELECT id FROM users WHERE email = $1', [MEMBER_EMAIL])
  const { rows: admins } = await query('SELECT id FROM users WHERE email = $1', [ADMIN_EMAIL])
  const title = `موقعیت کاربر عضو ${runId}`
  const future = new Date(Date.now() + 86_400_000).toISOString()

  const response = await api('POST', '/jobs', {
    body: {
      ...submission({ title }),
      status: 'published',
      published_at: future,
      publishedAt: future,
      user_id: String(admins[0].id),
      userId: String(admins[0].id),
    },
    cookie: memberCookie,
    remoteAddress: '203.0.113.156',
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  assert.equal(response.body.status, 'pending_review')

  const { rows } = await query(
    `SELECT status, published_at, user_id FROM job_ads WHERE public_token = $1`,
    [response.body.statusToken],
  )
  assert.equal(rows[0].status, 'pending_review', 'وضعیت ارسالی کاربر نادیده گرفته شد')
  assert.equal(rows[0].published_at, null)
  assert.equal(
    String(rows[0].user_id),
    String(members[0].id),
    'نویسنده فقط از نشست خود کاربر گرفته می‌شود، نه از بدنه',
  )

  const listed = await api('GET', '/api/jobs?limit=50')
  assert.equal(
    listed.body.items.some((item) => item.title === title),
    false,
    'آگهی عضو پیش از تأیید در فهرست عمومی نیست',
  )
})
