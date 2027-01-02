import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// درخواست ثبت آگهی متفرقه از سایت عمومی (بدون نشست): مهمان فرم را پر می‌کند،
// ردیف با وضعیت pending_review در classified_ads ذخیره می‌شود و تا تأیید مدیر در
// /api/classifieds دیده نمی‌شود. تأیید از صف بازبینی پنل وضعیت را active می‌کند و
// آگهی در فهرست و صفحهٔ جزئیات عمومی می‌آید.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `classifiedsubmit-admin-${runId}@example.test`
const SUBMITTER_EMAIL = `classifiedsubmit-submitter-${runId}@example.test`
const MEMBER_EMAIL = `classifiedsubmit-member-${runId}@example.test`
const CONTACT_EMAIL = `classifiedsubmit-${runId}@example.test`
const PASSWORD = 'ClassifiedSubmit123'

let app
let adminCookie
let submitterCookie
let submitterId

async function api(method, url, { body, cookie, remoteAddress = '203.0.113.90' } = {}) {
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
    title: `آگهی عمومی ${runId}`,
    description: 'توضیحات کامل آگهی متفرقه برای آزمون ثبت عمومی در دیتابیس.',
    categorySlug: 'housing',
    citySlug: 'stockholm',
    priceType: 'fixed',
    priceAmount: 4500,
    contactName: 'آگهی‌دهنده عمومی',
    contactEmail: CONTACT_EMAIL,
    contactPhone: '0701234567',
    ...overrides,
  }
}

before(async () => {
  app = await buildApp({ logger: false })
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.89',
    payload: { displayName: 'مدیر ثبت متفرقه', email: ADMIN_EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query('UPDATE users SET role = $1 WHERE email = $2', ['admin', ADMIN_EMAIL])
  const raw = signup.headers['set-cookie']
  adminCookie = (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
  submitterCookie = await signupUser(SUBMITTER_EMAIL, 'ثبت‌کننده متفرقه')
  const { rows: submitters } = await query('SELECT id FROM users WHERE email = $1', [SUBMITTER_EMAIL])
  submitterId = submitters[0].id
})

after(async () => {
  await query('DELETE FROM classified_ads WHERE contact_email = $1', [CONTACT_EMAIL])
  await query('DELETE FROM users WHERE email = ANY($1::text[])', [[ADMIN_EMAIL, SUBMITTER_EMAIL, MEMBER_EMAIL]])
  await app.close()
  await closePool()
})

async function signupUser(email, displayName) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.88',
    payload: { displayName, email, password: PASSWORD },
  })
  assert.equal(response.statusCode, 201, response.body)
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

test('an authenticated member submits a classified ad stored as pending_review while guest gets 401', async () => {
  const guest = await api('POST', '/classifieds', { body: submission(), remoteAddress: '203.0.113.87' })
  assert.equal(guest.status, 401)

  const response = await api('POST', '/classifieds', { body: submission(), cookie: submitterCookie })
  assert.equal(response.status, 201, JSON.stringify(response.body))

  const receipt = response.body
  assert.equal(receipt.kind, 'classified')
  assert.equal(receipt.status, 'pending_review')
  assert.equal(receipt.duplicate, false)
  assert.match(receipt.statusToken, /^[0-9a-f-]{36}$/i)

  const { rows } = await query(
    `SELECT title, status, published_at, user_id, price_amount, price_type,
            contact_name, contact_phone
       FROM classified_ads WHERE public_token = $1`,
    [receipt.statusToken],
  )
  assert.equal(rows.length, 1, 'ردیف در classified_ads ذخیره شد')
  assert.equal(rows[0].status, 'pending_review')
  assert.equal(rows[0].published_at, null, 'پیش از تأیید منتشر نمی‌شود')
  assert.equal(String(rows[0].user_id), String(submitterId), 'آگهی به کاربر واردشده متصل می‌شود')
  assert.equal(Number(rows[0].price_amount), 4500)
  assert.equal(rows[0].price_type, 'fixed')
  assert.equal(rows[0].contact_name, 'آگهی‌دهنده عمومی')

  const listed = await api('GET', '/api/classifieds?limit=50')
  assert.equal(
    listed.body.items.some((item) => item.title === submission().title),
    false,
    'آگهی در انتظار بررسی در فهرست عمومی نیست',
  )

  const status = await api('GET', `/api/classifieds/status/${receipt.statusToken}`)
  assert.equal(status.status, 200)
  assert.equal(status.body.status, 'pending_review')
  assert.equal(status.headers['cache-control'], 'no-store')

  const malformedToken = await api('GET', '/api/classifieds/status/not-a-token')
  assert.equal(malformedToken.status, 404)
  assert.equal(malformedToken.body.code, 'not_found')
})

test('admin approval publishes the submitted classified in the public list', async () => {
  const title = `آگهی تأییدی ${runId}`
  const created = await api('POST', '/classifieds', {
    body: submission({ title }),
    cookie: submitterCookie,
    remoteAddress: '203.0.113.91',
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))

  const approved = await api('POST', `/admin/listings/classified/${created.body.id}/approve`, {
    body: { durationDays: 30 },
    cookie: adminCookie,
    remoteAddress: '203.0.113.91',
  })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))
  assert.equal(approved.body.status, 'active')
  assert.ok(approved.body.publishedAt, 'زمان انتشار ثبت شد')

  const listed = await api('GET', '/api/classifieds?limit=50')
  const item = listed.body.items.find((entry) => entry.title === title)
  assert.ok(item, 'آگهی تأییدشده در فهرست عمومی دیده می‌شود')
  assert.equal(item.slug, created.body.slug)

  const detail = await api('GET', `/api/classifieds/${item.slug}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.body.title, title)

  const status = await api('GET', `/api/classifieds/status/${created.body.statusToken}`)
  assert.equal(status.body.status, 'active')
})

test('a tampered payload cannot publish or claim another author', async () => {
  const { rows: admins } = await query('SELECT id FROM users WHERE email = $1', [ADMIN_EMAIL])
  const adminId = admins[0].id
  const title = `آگهی دستکاری‌شده ${runId}`
  const future = new Date(Date.now() + 86_400_000).toISOString()

  const response = await api('POST', '/classifieds', {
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
    remoteAddress: '203.0.113.92',
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  assert.equal(response.body.status, 'pending_review', 'وضعیت بدنه نادیده گرفته شد')

  const { rows } = await query(
    `SELECT id, slug, status, published_at, user_id, reviewed_at, reviewed_by,
            expires_at
       FROM classified_ads WHERE public_token = $1`,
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
  assert.notEqual(row.slug, 'hacked-slug', 'اسلاگ بدنه ذخیره نشد')

  // ردیف باید فقط در صف بازبینی پنل باشد، نه در محتوای عمومی.
  const queue = await api(
    'GET',
    `/admin/listings?kind=classified&status=pending_review&q=${encodeURIComponent(title)}`,
    { cookie: adminCookie, remoteAddress: '203.0.113.92' },
  )
  assert.equal(queue.status, 200, JSON.stringify(queue.body))
  assert.ok(
    queue.body.items.some(
      (item) => item.kind === 'classified' && item.title === title && item.status === 'pending_review',
    ),
    'آگهی دستکاری‌شده در صف بازبینی دیده می‌شود',
  )

  const listed = await api('GET', '/api/classifieds?limit=50')
  assert.equal(
    listed.body.items.some((item) => item.title === title),
    false,
    'ردیف دستکاری‌شده در فهرست عمومی نیست',
  )
  assert.equal((await api('GET', `/api/classifieds/${row.slug}`)).status, 404)

  const approved = await api('POST', `/admin/listings/classified/${row.id}/approve`, {
    body: { durationDays: 7 },
    cookie: adminCookie,
    remoteAddress: '203.0.113.92',
  })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))
  assert.equal(approved.body.status, 'active')

  const afterApproval = await api('GET', '/api/classifieds?limit=50')
  assert.ok(
    afterApproval.body.items.some((item) => item.title === title),
    'پس از تأیید مدیر در فهرست عمومی دیده می‌شود',
  )
})

test('submissions validate fields with field-level errors', async () => {
  const missingAmount = await api('POST', '/classifieds', {
    body: submission({ priceType: 'fixed', priceAmount: null }),
    cookie: submitterCookie,
    remoteAddress: '203.0.113.93',
  })
  assert.equal(missingAmount.status, 422)
  assert.ok(missingAmount.body.fields.priceAmount)

  const badCategory = await api('POST', '/classifieds', {
    body: submission({ categorySlug: 'no-such-category' }),
    cookie: submitterCookie,
    remoteAddress: '203.0.113.94',
  })
  assert.equal(badCategory.status, 422)
  assert.ok(badCategory.body.fields.categorySlug)

  const missingContact = await api('POST', '/classifieds', {
    body: submission({ contactName: '' }),
    cookie: submitterCookie,
    remoteAddress: '203.0.113.95',
  })
  assert.equal(missingContact.status, 422)
  assert.ok(missingContact.body.fields.contactName)
})

test('an authenticated submission keeps its own identity and still needs approval', async () => {
  const memberCookie = await signupUser(MEMBER_EMAIL, 'عضو ثبت متفرقه')
  const { rows: members } = await query('SELECT id FROM users WHERE email = $1', [MEMBER_EMAIL])
  const { rows: admins } = await query('SELECT id FROM users WHERE email = $1', [ADMIN_EMAIL])
  const title = `آگهی کاربر عضو ${runId}`

  const response = await api('POST', '/classifieds', {
    body: {
      ...submission({ title }),
      user_id: String(admins[0].id),
      userId: String(admins[0].id),
    },
    cookie: memberCookie,
    remoteAddress: '203.0.113.96',
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  assert.equal(response.body.status, 'pending_review')

  const { rows } = await query(
    `SELECT status, published_at, user_id FROM classified_ads WHERE public_token = $1`,
    [response.body.statusToken],
  )
  assert.equal(rows[0].status, 'pending_review')
  assert.equal(rows[0].published_at, null)
  assert.equal(
    String(rows[0].user_id),
    String(members[0].id),
    'نویسنده فقط از نشست خود کاربر گرفته می‌شود، نه از بدنه',
  )
})

test('search pagination carries its relevance score into the next cursor page', async () => {
  const term = `cursor-${runId}`
  for (const suffix of ['one', 'two']) {
    const created = await api('POST', '/classifieds', {
      body: submission({ title: `${term} ${suffix}` }),
      cookie: submitterCookie,
      remoteAddress: '203.0.113.97',
    })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const approved = await api('POST', `/admin/listings/classified/${created.body.id}/approve`, {
      body: { durationDays: 30 },
      cookie: adminCookie,
      remoteAddress: '203.0.113.97',
    })
    assert.equal(approved.status, 200, JSON.stringify(approved.body))
  }

  const first = await api('GET', `/api/classifieds?q=${term}&limit=1`)
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.equal(first.body.items.length, 1)
  assert.ok(first.body.nextCursor)

  const second = await api(
    'GET',
    `/api/classifieds?q=${term}&limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`,
  )
  assert.equal(second.status, 200, JSON.stringify(second.body))
  assert.equal(second.body.items.length, 1)
  assert.notEqual(second.body.items[0].id, first.body.items[0].id)
})
