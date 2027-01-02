import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closePool, query } from '../src/db/pool.js'

// مدیریت آگهی مهمان با توکن پیگیری: ویرایش (بازگشت به بازبینی)، تمدید
// (بدون بازبینی، با throttle) و بستن (خروج از فهرست بدون حذف ردیف).
// مالکیت فقط با توکن UUID اثبات می‌شود؛ توکن در پاسخ‌ها تکرار نمی‌شود.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const jobEmail = `manage-job-${runId}@example.test`
const classifiedEmail = `manage-cls-${runId}@example.test`
const created = { job: null, classified: null }

let app
let authCookie = ''
let authUserId = null

before(async () => {
  app = await buildApp({ logger: false })
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    remoteAddress: '198.51.100.192',
    headers: { origin: ORIGIN },
    payload: { displayName: 'آزمون مدیریت', email: `manage-auth-${runId}@example.test`, password: 'ManageUser123!' },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  const sid = signup.cookies.find((c) => c.name === config.session.cookieName)?.value
  authCookie = `${config.session.cookieName}=${sid}`
  authUserId = signup.json().user.id
})

after(async () => {
  await query('DELETE FROM notification_outbox WHERE recipient = ANY($1::text[])', [
    [jobEmail, classifiedEmail],
  ])
  await query('DELETE FROM job_ads WHERE contact_email = $1', [jobEmail])
  await query('DELETE FROM classified_ads WHERE contact_email = $1', [classifiedEmail])
  if (authUserId) await query('DELETE FROM users WHERE id = $1', [authUserId])
  await app?.close()
  await closePool()
})

function api(method, url, body) {
  return app.inject({
    method,
    url,
    headers: {
      origin: ORIGIN,
      ...(authCookie ? { cookie: authCookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: body } : {}),
  })
}

async function createJob(overrides = {}) {
  const response = await api('POST', '/api/jobs', {
    title: `آگهی مدیریتی ${runId}`,
    description: 'شرح کامل موقعیت شغلی برای آزمون مدیریت آگهی مهمان',
    categorySlug: 'it',
    citySlug: 'stockholm',
    employmentType: 'full-time',
    companyName: 'شرکت آزمون مدیریت',
    contactEmail: jobEmail,
    applyUrl: 'https://example.test/apply',
    salaryMin: 30000,
    salaryMax: 40000,
    ...overrides,
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json()
}

async function createClassified(overrides = {}) {
  const response = await api('POST', '/api/classifieds', {
    title: `آگهی متفرقه مدیریتی ${runId}`,
    description: 'توضیح کامل آگهی متفرقه برای آزمون مدیریت توسط مهمان',
    categorySlug: 'housing',
    citySlug: 'stockholm',
    priceType: 'fixed',
    priceAmount: 5000,
    contactName: 'آزمون مدیریت',
    contactEmail: classifiedEmail,
    contactPhone: '0700000000',
    ...overrides,
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json()
}

test('job edit rejects unknown category/city and rejected listings cannot be edited, renewed or closed', async () => {
  const receipt = await createJob({ title: `آگهی ردشده ${runId}` })
  const token = receipt.statusToken
  const status = await api('GET', `/api/jobs/status/${token}`)
  assert.equal(status.statusCode, 200)

  const badCategory = await api('PATCH', `/api/jobs/status/${token}`, {
    ...status.json().content,
    categorySlug: 'not-a-real-category',
  })
  assert.equal(badCategory.statusCode, 422)
  assert.ok(badCategory.json().fields.categorySlug)

  const badCity = await api('PATCH', `/api/jobs/status/${token}`, {
    ...status.json().content,
    citySlug: 'not-a-real-city',
  })
  assert.equal(badCity.statusCode, 422)
  assert.ok(badCity.json().fields.citySlug)

  const goodCity = await api('PATCH', `/api/jobs/status/${token}`, {
    ...status.json().content,
    citySlug: 'stockholm',
  })
  assert.equal(goodCity.statusCode, 200, JSON.stringify(goodCity.json()))

  await query("UPDATE job_ads SET status = 'rejected' WHERE id = $1", [receipt.id])
  const editRejected = await api('PATCH', `/api/jobs/status/${token}`, status.json().content)
  assert.equal(editRejected.statusCode, 409)
  assert.equal(editRejected.json().code, 'listing_rejected')

  const renewRejected = await api('POST', `/api/jobs/status/${token}/renew`)
  assert.equal(renewRejected.statusCode, 409)
  assert.equal(renewRejected.json().code, 'not_renewable')

  const closeRejected = await api('POST', `/api/jobs/status/${token}/close`)
  assert.equal(closeRejected.statusCode, 409)
  assert.equal(closeRejected.json().code, 'listing_rejected')
})

test('job: token status exposes editable content, edit re-enters review', async () => {
  const receipt = await createJob()
  created.job = receipt
  const token = receipt.statusToken

  const status = await api('GET', `/api/jobs/status/${token}`)
  assert.equal(status.statusCode, 200, status.body)
  const body = status.json()
  assert.equal(body.status, 'pending_review')
  assert.equal(body.canEdit, true)
  assert.equal(body.canRenew, false)
  assert.equal(body.content.categorySlug, 'it')
  assert.equal(body.content.citySlug, 'stockholm')
  assert.equal(body.content.employmentType, 'full-time')
  assert.equal(body.content.companyName, 'شرکت آزمون مدیریت')
  assert.equal(body.content.salaryMin, 30000)
  created.jobContent = body.content
  assert.ok(!JSON.stringify(body).includes(token), 'توکن نباید در پاسخ تکرار شود')
  assert.match(status.headers['cache-control'] ?? '', /no-store/)

  const edited = await api('PATCH', `/api/jobs/status/${token}`, {
    ...body.content,
    title: `عنوان ویرایش‌شده ${runId}`,
    contactEmail: jobEmail,
    categorySlug: 'it',
    citySlug: null,
    applyUrl: null,
    salaryMin: null,
    salaryMax: null,
  })
  assert.equal(edited.statusCode, 200, edited.body)
  assert.equal(edited.json().title, `عنوان ویرایش‌شده ${runId}`)
  assert.equal(edited.json().status, 'pending_review')
  assert.equal(edited.json().content.citySlug, '')
  assert.equal(edited.json().content.salaryMin, null)

  const stored = await query('SELECT title, status, location_id FROM job_ads WHERE id = $1', [
    receipt.id,
  ])
  assert.equal(stored.rows[0].title, `عنوان ویرایش‌شده ${runId}`)
  assert.equal(stored.rows[0].status, 'pending_review')
  assert.equal(stored.rows[0].location_id, null)
})

test('job: renew extends an approved listing, throttles, and close removes it from public', async () => {
  const receipt = created.job
  const token = receipt.statusToken

  await query(
    `UPDATE job_ads SET status = 'active', published_at = now(),
            expires_at = now() + interval '5 days', reviewed_at = now()
      WHERE id = $1`,
    [receipt.id],
  )

  const before = await api('GET', `/api/jobs/status/${token}`)
  assert.equal(before.json().canRenew, true)
  const oldExpiry = new Date(before.json().expiresAt).getTime()

  const renewed = await api('POST', `/api/jobs/status/${token}/renew`)
  assert.equal(renewed.statusCode, 200, renewed.body)
  const renewedBody = renewed.json()
  assert.equal(renewedBody.status, 'active')
  const newExpiry = new Date(renewedBody.expiresAt).getTime()
  assert.ok(
    Math.abs(newExpiry - (oldExpiry + 30 * 24 * 3600 * 1000)) < 5000,
    'تمدید باید ۳۰ روز به مهلت فعلی اضافه کند',
  )
  assert.ok(renewedBody.renewedAt)

  const again = await api('POST', `/api/jobs/status/${token}/renew`)
  assert.equal(again.statusCode, 429)
  assert.equal(again.json().code, 'renew_too_soon')

  const publicList = await api('GET', '/api/jobs?category=it&limit=50')
  assert.equal(publicList.statusCode, 200)
  assert.ok(
    publicList.json().items.some((item) => item.slug === receipt.slug),
    'آگهی فعال باید در فهرست عمومی باشد',
  )

  const closed = await api('POST', `/api/jobs/status/${token}/close`)
  assert.equal(closed.statusCode, 200, closed.body)
  assert.equal(closed.json().status, 'expired')
  assert.ok(closed.json().closedAt)
  assert.equal(closed.json().canEdit, false)
  assert.equal(closed.json().canRenew, false)

  const afterClose = await api('GET', '/api/jobs?category=it&limit=50')
  assert.ok(
    !afterClose.json().items.some((item) => item.slug === receipt.slug),
    'آگهی بسته نباید در فهرست عمومی باشد',
  )

  const editClosed = await api('PATCH', `/api/jobs/status/${token}`, closed.json().content)
  assert.equal(editClosed.statusCode, 409)
  assert.equal(editClosed.json().code, 'listing_closed')

  const renewClosed = await api('POST', `/api/jobs/status/${token}/renew`)
  assert.equal(renewClosed.statusCode, 409)
  assert.equal(renewClosed.json().code, 'listing_closed')

  // بستن دوباره idempotent است و ردیف را حذف نمی‌کند.
  const closeAgain = await api('POST', `/api/jobs/status/${token}/close`)
  assert.equal(closeAgain.statusCode, 200)
  const { rows } = await query('SELECT status, closed_at FROM job_ads WHERE id = $1', [receipt.id])
  assert.equal(rows[0].status, 'expired')
  assert.ok(rows[0].closed_at)
})

test('job edit validation and unknown tokens are rejected', async () => {
  const token = created.job.statusToken
  const bad = await api('PATCH', `/api/jobs/status/${token}`, {
    title: 'اب',
    description: 'کوتاه',
    categorySlug: 'BAD SLUG',
    employmentType: 'nope',
    companyName: '',
    contactEmail: 'not-an-email',
  })
  assert.equal(bad.statusCode, 422)
  assert.equal(bad.json().code, 'validation_failed')
  assert.ok(bad.json().fields.title && bad.json().fields.categorySlug)
  assert.ok(bad.json().fields.contactEmail)

  const inverted = await api('PATCH', `/api/jobs/status/${token}`, {
    title: `حقوق نامعتبر ${runId}`,
    description: 'توضیح کافی برای اعتبارسنجی حقوق در ویرایش آگهی',
    categorySlug: 'it',
    employmentType: 'full-time',
    companyName: 'شرکت آزمون',
    contactEmail: jobEmail,
    salaryMin: 50000,
    salaryMax: 10000,
  })
  assert.equal(inverted.statusCode, 422)
  assert.ok(inverted.json().fields.salaryMin)

  const missing = await api('GET', `/api/jobs/status/${randomUUID()}`)
  assert.equal(missing.statusCode, 404)
  const malformed = await api('POST', '/api/jobs/status/not-a-token/renew')
  assert.equal(malformed.statusCode, 404)
})

test('classified: edit, renew, close and price validation with the same token', async () => {
  const receipt = await createClassified()
  const token = receipt.statusToken
  created.classified = receipt

  const status = await api('GET', `/api/classifieds/status/${token}`)
  assert.equal(status.statusCode, 200, status.body)
  const body = status.json()
  assert.equal(body.content.priceType, 'fixed')
  assert.equal(body.content.priceAmount, 5000)
  assert.equal(body.content.contactPhone, '+46700000000')

  const badPrice = await api('PATCH', `/api/classifieds/status/${token}`, {
    ...body.content,
    title: `آگهی با قیمت ناسازگار ${runId}`,
    description: 'توضیح کامل برای آزمون قیمت ناسازگار در ویرایش',
    priceType: 'free',
    priceAmount: 5000,
  })
  assert.equal(badPrice.statusCode, 422)
  assert.ok(badPrice.json().fields.priceAmount)

  const edited = await api('PATCH', `/api/classifieds/status/${token}`, {
    ...body.content,
    title: `آگهی ویرایش‌شده ${runId}`,
    description: 'توضیح تازه برای آگهی متفرقهٔ ویرایش‌شده با توکن',
    priceType: 'negotiable',
    priceAmount: null,
    citySlug: null,
  })
  assert.equal(edited.statusCode, 200, edited.body)
  assert.equal(edited.json().title, `آگهی ویرایش‌شده ${runId}`)
  assert.equal(edited.json().content.priceType, 'negotiable')
  assert.equal(edited.json().status, 'pending_review')

  await query(
    `UPDATE classified_ads SET status = 'active', published_at = now(),
            expires_at = now() + interval '1 day'
      WHERE id = $1`,
    [receipt.id],
  )

  const renewed = await api('POST', `/api/classifieds/status/${token}/renew`)
  assert.equal(renewed.statusCode, 200, renewed.body)
  assert.equal(renewed.json().status, 'active')

  const closed = await api('POST', `/api/classifieds/status/${token}/close`)
  assert.equal(closed.statusCode, 200, closed.body)
  assert.equal(closed.json().canEdit, false)

  const publicList = await api('GET', '/api/classifieds?category=housing&limit=50')
  assert.ok(
    !publicList.json().items.some((item) => item.slug === receipt.slug),
    'آگهی متفرقه بسته‌شده نباید عمومی باشد',
  )
})

test('rotate issues a dashed UUID token, invalidates the old one and also works on 410 expired tokens', async () => {
  for (const [kind, collection, create] of [
    ['job', 'jobs', createJob],
    ['classified', 'classifieds', createClassified],
  ]) {
    const receipt = await create({ title: `آگهی چرخش توکن ${kind} ${runId}` })
    const oldToken = receipt.statusToken

    const rotated = await api('POST', `/api/${collection}/status/${oldToken}/rotate`)
    assert.equal(rotated.statusCode, 200, rotated.body)
    assert.equal(rotated.headers['cache-control'], 'no-store')
    const { token: newToken, expiresAt } = rotated.json()
    // توکن جدید باید همان قالب مسیرها را داشته باشد؛ وگرنه لینک جدید ۴۰۴ می‌شود.
    assert.match(newToken, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    assert.ok(new Date(expiresAt).getTime() > Date.now())

    assert.equal((await api('GET', `/api/${collection}/status/${newToken}`)).statusCode, 200)
    assert.equal((await api('GET', `/api/${collection}/status/${oldToken}`)).statusCode, 404)
    assert.equal((await api('POST', `/api/${collection}/status/${oldToken}/rotate`)).statusCode, 404)

    // توکن منقضی: GET ۴۱۰، و rotate هم باید ۴۱۰ برگرداند (چرخش بدون احراز مجدد با لینک منقضی مجاز نیست).
    const table = kind === 'job' ? 'job_ads' : 'classified_ads'
    await query(
      `UPDATE ${table} SET manage_token_expires_at = now() - interval '1 minute' WHERE public_token = $1`,
      [newToken],
    )
    const expired = await api('GET', `/api/${collection}/status/${newToken}`)
    assert.equal(expired.statusCode, 410)
    assert.equal(expired.json().code, 'manage_token_expired')
    assert.equal((await api('POST', `/api/${collection}/status/${newToken}/renew`)).statusCode, 410)

    const blocked = await api('POST', `/api/${collection}/status/${newToken}/rotate`)
    assert.equal(blocked.statusCode, 410, blocked.body)
    assert.equal(blocked.json().code, 'manage_token_expired')
  }
})

test('submission receipts are never cacheable and email-link routes are disabled (501) without RSA keys', async () => {
  const jobReceipt = await api('POST', '/api/jobs', {
    title: `رسید بدون کش ${runId}`,
    description: 'شرح کامل موقعیت شغلی برای آزمون هدر کش رسید ثبت',
    categorySlug: 'it',
    employmentType: 'full-time',
    companyName: 'شرکت آزمون کش',
    contactEmail: jobEmail,
  })
  assert.equal(jobReceipt.statusCode, 201, jobReceipt.body)
  assert.equal(jobReceipt.headers['cache-control'], 'no-store')

  const clsReceipt = await api('POST', '/api/classifieds', {
    title: `رسید متفرقه بدون کش ${runId}`,
    description: 'توضیح کامل آگهی متفرقه برای آزمون هدر کش رسید ثبت',
    categorySlug: 'housing',
    priceType: 'negotiable',
    contactName: 'آزمون کش',
    contactEmail: classifiedEmail,
  })
  assert.equal(clsReceipt.statusCode, 201, clsReceipt.body)
  assert.equal(clsReceipt.headers['cache-control'], 'no-store')

  for (const [collection, token] of [
    ['jobs', jobReceipt.json().statusToken],
    ['classifieds', clsReceipt.json().statusToken],
  ]) {
    const link = await api('POST', `/api/${collection}/status/${token}/email-link`)
    assert.equal(link.statusCode, 501)
    assert.equal(link.json().code, 'email_link_disabled')
    const exchange = await api('POST', `/api/${collection}/status/email-token/exchange`, {
      emailToken: 'x'.repeat(60),
    })
    assert.equal(exchange.statusCode, 501)
  }
  const queued = await query('SELECT 1 FROM notification_outbox WHERE template = $1 AND recipient = ANY($2::text[])', [
    'manage_link',
    [jobEmail, classifiedEmail],
  ])
  assert.equal(queued.rows.length, 0)
})
