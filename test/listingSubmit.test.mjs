import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import path from 'node:path'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closePool, query } from '../src/db/pool.js'
import {
  buildListingPayload,
  emptyListingForm,
  validateListingForm,
} from '../../frontend/src/lib/listingForm.ts'

// ثبت آگهی توسط کاربر: ردیف در جدول خودش (classified_ads / job_ads) با وضعیت
// «در انتظار بررسی»، توکن پیگیری، تصویر ذخیره‌شده و همان قواعدی که فرم کلاینت
// اعمال می‌کند. مسیرهای خطا هم باید خطای واقعی سرور بدهند، نه موفقیت.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const USER_EMAIL = `listing-user-${runId}@example.test`
const USER_PASSWORD = 'ListingTest123'
const BOUNDARY = `----listing${runId}`
const uploadedFiles = []

let app
let cookie
const createdEmails = [USER_EMAIL]

function values(overrides = {}) {
  return {
    ...emptyListingForm('classified'),
    title: `آگهی تست ${runId}`,
    description: 'توضیحات کامل آگهی برای آزمون ثبت در دیتابیس',
    categorySlug: 'housing',
    citySlug: 'stockholm',
    priceType: 'negotiable',
    priceAmount: '',
    contactName: 'آزمون آگهی',
    contactEmail: USER_EMAIL,
    ...overrides,
  }
}

function jobValues(overrides = {}) {
  return {
    ...emptyListingForm('job'),
    title: `موقعیت تست ${runId}`,
    description: 'شرح موقعیت شغلی برای آزمون ثبت آگهی کاری',
    categorySlug: 'it',
    citySlug: 'stockholm',
    companyName: 'Listing Test AB',
    contactEmail: USER_EMAIL,
    employmentType: 'full-time',
    ...overrides,
  }
}

function post(url, payload, { remoteAddress = '203.0.113.61', withCookie = true, cookie: override = null } = {}) {
  const sessionCookie = override ?? cookie
  return app.inject({
    method: 'POST',
    url,
    headers: {
      origin: ORIGIN,
      ...(withCookie && sessionCookie ? { cookie: sessionCookie } : {}),
    },
    remoteAddress,
    payload,
  })
}

/**
 * سقف ثبت آگهی برای کاربر وارد‌شده کلیدش شناسه‌ی اوست، نه IP؛ پس تست‌هایی که
 * سهمیه‌ی مسیر را مصرف می‌کنند (اعتبارسنجی و سقف نرخ) کاربر تازه می‌گیرند تا
 * سهمیه‌ی تست‌های قبلی روی آن‌ها اثر نگذارد.
 */
async function createUser(label, ip) {
  const email = `listing-${label}-${runId}@example.test`
  createdEmails.push(email)
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: ip,
    payload: { displayName: 'Listing Test', email, password: USER_PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  const raw = signup.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

function tinyPng(width, height) {
  const buffer = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0)
  buffer.writeUInt32BE(13, 8)
  buffer.write('IHDR', 12, 'ascii')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  buffer[24] = 8
  buffer[25] = 6
  return buffer
}

function multipartBody(image) {
  const head = Buffer.from(
    `--${BOUNDARY}\r\n` +
      'Content-Disposition: form-data; name="file"; filename="listing.png"\r\n' +
      'Content-Type: image/png\r\n\r\n',
  )
  return Buffer.concat([head, image, Buffer.from(`\r\n--${BOUNDARY}--\r\n`)])
}

before(async () => {
  app = await buildApp({ logger: false })
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.60',
    payload: { displayName: 'Listing Test', email: USER_EMAIL, password: USER_PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  const raw = signup.headers['set-cookie']
  cookie = (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
})

after(async () => {
  await query('DELETE FROM classified_ads WHERE contact_email = $1', [USER_EMAIL])
  await query('DELETE FROM job_ads WHERE contact_email = $1', [USER_EMAIL])
  await query('DELETE FROM users WHERE email = ANY($1::text[])', [createdEmails])
  for (const file of uploadedFiles) {
    await unlink(path.join(config.uploads.dir, file)).catch(() => {})
  }
  await app.close()
  await closePool()
})

test('client validation mirrors the server rules before sending', () => {
  const empty = validateListingForm(emptyListingForm('classified'), null)
  assert.ok(empty.title)
  assert.ok(empty.description)
  assert.ok(empty.categorySlug)
  assert.ok(empty.contactName)
  assert.ok(empty.contactEmail)

  const freeWithPrice = validateListingForm(
    values({ priceType: 'free', priceAmount: '1200' }),
    null,
  )
  assert.equal(freeWithPrice.priceAmount, 'برای این نوع قیمت، مبلغ را خالی بگذارید')

  const fixedWithoutPrice = validateListingForm(values({ priceType: 'fixed' }), null)
  assert.equal(fixedWithoutPrice.priceAmount, 'برای قیمت ثابت یا ماهانه، مبلغ را وارد کنید')

  const badSalary = validateListingForm(
    jobValues({ salaryMin: '50000', salaryMax: '40000' }),
    null,
  )
  assert.equal(badSalary.salaryMin, 'حداقل حقوق نباید بیشتر از حداکثر باشد')

  const valid = validateListingForm(values({ priceType: 'fixed', priceAmount: '۱۲۰۰۰' }), null)
  assert.deepEqual(valid, {}, 'فرم معتبر خطایی ندارد')
})

test('a classified submission is stored pending_review with a tracking token', async () => {
  const formValues = values({
    title: `  آگهی مسکن ${runId}  `,
    contactEmail: `  ${USER_EMAIL.toUpperCase()}  `,
    priceType: 'fixed',
    priceAmount: '13 500',
    contactPhone: '',
  })
  const payload = buildListingPayload(formValues, null)

  assert.equal(payload.title, `آگهی مسکن ${runId}`, 'عنوان trim می‌شود')
  assert.equal(payload.contactEmail, USER_EMAIL, 'ایمیل lowercase می‌شود')
  assert.equal(payload.priceAmount, 13500, 'مبلغ با جداکننده به عدد تبدیل می‌شود')
  assert.equal(payload.contactPhone, null, 'فیلد خالی null است')
  assert.equal(payload.imageUrl, null)

  const response = await post('/api/classifieds', payload)
  assert.equal(response.statusCode, 201, response.body)
  const receipt = response.json()

  assert.equal(receipt.kind, 'classified')
  assert.equal(receipt.status, 'pending_review')
  assert.equal(receipt.duplicate, false)
  assert.match(receipt.statusToken, /^[0-9a-f-]{36}$/i)

  const rows = await query(
    `SELECT a.title, a.description, a.price_amount, a.price_type, a.contact_email,
            a.contact_phone, a.status, a.published_at, a.user_id, a.public_token,
            c.slug AS category_slug, l.slug AS city_slug
       FROM classified_ads a
       JOIN classified_categories c ON c.id = a.category_id
       LEFT JOIN locations l ON l.id = a.location_id
      WHERE a.public_token = $1`,
    [receipt.statusToken],
  )
  assert.equal(rows.rowCount, 1, 'آگهی در جدول خودش ذخیره شد')
  const row = rows.rows[0]
  assert.equal(row.title, `آگهی مسکن ${runId}`)
  assert.equal(row.price_amount, '13500.00')
  assert.equal(row.price_type, 'fixed')
  assert.equal(row.contact_email, USER_EMAIL)
  assert.equal(row.contact_phone, null)
  assert.equal(row.status, 'pending_review')
  assert.equal(row.published_at, null, 'آگهی کاربر بدون تأیید منتشر نمی‌شود')
  assert.ok(row.user_id, 'نویسنده آگهی ثبت می‌شود')
  assert.equal(row.category_slug, 'housing')
  assert.equal(row.city_slug, 'stockholm')

  const listed = await app.inject({ method: 'GET', url: '/api/classifieds?limit=50' })
  assert.equal(
    listed.json().items.some((item) => item.title === `آگهی مسکن ${runId}`),
    false,
    'آگهی در انتظار بررسی در فهرست عمومی نیست',
  )

  const status = await app.inject({
    method: 'GET',
    url: `/api/classifieds/status/${receipt.statusToken}`,
    remoteAddress: '203.0.113.62',
  })
  assert.equal(status.statusCode, 200)
  assert.equal(status.json().status, 'pending_review')
  assert.equal(status.json().title, `آگهی مسکن ${runId}`)
  assert.equal(status.headers['cache-control'], 'no-store')
})

test('an uploaded image is stored and attached to the classified ad', async () => {
  const upload = await app.inject({
    method: 'POST',
    url: '/api/ad-requests/images',
    headers: { origin: ORIGIN, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    remoteAddress: '203.0.113.63',
    payload: multipartBody(tinyPng(800, 600)),
  })
  assert.equal(upload.statusCode, 201, upload.body)
  const image = upload.json()

  const fileName = image.url.split('/').at(-1)
  uploadedFiles.push(fileName)
  assert.ok(existsSync(path.join(config.uploads.dir, fileName)), 'فایل تصویر ذخیره شد')

  const payload = buildListingPayload(values({ title: `آگهی تصویری ${runId}` }), {
    url: image.url,
    width: image.width,
    height: image.height,
  })
  const response = await post('/api/classifieds', payload, { remoteAddress: '203.0.113.63' })
  assert.equal(response.statusCode, 201, response.body)

  const rows = await query(
    `SELECT i.url, i.width, i.height, i.sort_order
       FROM classified_ad_images i
       JOIN classified_ads a ON a.id = i.ad_id
      WHERE a.public_token = $1`,
    [response.json().statusToken],
  )
  assert.equal(rows.rowCount, 1, 'تصویر به آگهی وصل شد')
  assert.equal(rows.rows[0].url, image.url)
  assert.equal(rows.rows[0].width, 800)
  assert.equal(rows.rows[0].height, 600)
  assert.equal(rows.rows[0].sort_order, 0)
})

test('a job submission is stored in job_ads with the DB enum and salary', async () => {
  const payload = buildListingPayload(
    jobValues({
      title: `موقعیت برنامه‌نویس ${runId}`,
      employmentType: 'part-time',
      salaryMin: '45000',
      salaryMax: '55000',
      applyUrl: `https://example.test/jobs/${runId}`,
    }),
    null,
  )

  assert.equal(payload.employmentType, 'part-time')

  const response = await post('/api/jobs', payload, { remoteAddress: '203.0.113.64' })
  assert.equal(response.statusCode, 201, response.body)
  const receipt = response.json()
  assert.equal(receipt.kind, 'job')

  const rows = await query(
    `SELECT j.title, j.employment_type, j.company_name, j.contact_email,
            j.salary_min, j.salary_max, j.status, j.published_at, j.user_id,
            c.slug AS category_slug
       FROM job_ads j
       JOIN job_categories c ON c.id = j.category_id
      WHERE j.public_token = $1`,
    [receipt.statusToken],
  )
  assert.equal(rows.rowCount, 1)
  const row = rows.rows[0]
  assert.equal(row.employment_type, 'part_time', 'اسلاگ فرانت به enum دیتابیس نگاشت می‌شود')
  assert.equal(row.company_name, 'Listing Test AB')
  assert.equal(Number(row.salary_min), 45000)
  assert.equal(Number(row.salary_max), 55000)
  assert.equal(row.status, 'pending_review')
  assert.equal(row.published_at, null)
  assert.ok(row.user_id)
  assert.equal(row.category_slug, 'it')

  const status = await app.inject({
    method: 'GET',
    url: `/api/jobs/status/${receipt.statusToken}`,
    remoteAddress: '203.0.113.64',
  })
  assert.equal(status.statusCode, 200)
  assert.equal(status.json().kind, 'job')
  assert.equal(status.json().companyName, 'Listing Test AB')
})

test('a repeated submission is stored but flagged as duplicate', async () => {
  const title = `آگهی تکراری ${runId}`
  const first = await post(
    '/api/classifieds',
    buildListingPayload(values({ title }), null),
    { remoteAddress: '203.0.113.65' },
  )
  assert.equal(first.statusCode, 201, first.body)
  assert.equal(first.json().duplicate, false)

  const second = await post(
    '/api/classifieds',
    buildListingPayload(values({ title }), null),
    { remoteAddress: '203.0.113.65' },
  )
  assert.equal(second.statusCode, 201, second.body)
  assert.equal(second.json().duplicate, true, 'UI با همین پرچم هشدار می‌دهد')
  assert.match(second.json().message, /شبیه/)

  const rows = await query(
    `SELECT a.duplicate_of, b.title
       FROM classified_ads a
       JOIN classified_ads b ON b.id = a.duplicate_of
      WHERE a.public_token = $1`,
    [second.json().statusToken],
  )
  assert.equal(rows.rowCount, 1, 'ارجاع به آگهی قبلی ذخیره شد')
  assert.equal(rows.rows[0].title, title)
})

test('server validation rejects bad input with field-level errors', async () => {
  // این تست چند درخواست به مسیرهای ثبت می‌فرستد؛ سهمیه‌ی کاربر اصلی دست‌نخورده می‌ماند.
  const validationCookie = await createUser('validation', '203.0.113.66')
  const badCategory = await post(
    '/api/classifieds',
    buildListingPayload(values({ categorySlug: 'no-such-category' }), null),
    { remoteAddress: '203.0.113.66', cookie: validationCookie },
  )
  assert.equal(badCategory.statusCode, 422, badCategory.body)
  assert.ok(badCategory.json().fields.categorySlug)

  const badPrice = await post(
    '/api/classifieds',
    buildListingPayload(values({ priceType: 'fixed', priceAmount: '' }), null),
    { remoteAddress: '203.0.113.66', cookie: validationCookie },
  )
  assert.equal(badPrice.statusCode, 422)
  assert.ok(badPrice.json().fields.priceAmount)

  const badCity = await post(
    '/api/classifieds',
    buildListingPayload(values({ citySlug: 'no-such-city' }), null),
    { remoteAddress: '203.0.113.66', cookie: validationCookie },
  )
  assert.equal(badCity.statusCode, 422)
  assert.ok(badCity.json().fields.citySlug)

  const badSalary = await post(
    '/api/jobs',
    { ...buildListingPayload(jobValues(), null), salaryMin: 50000, salaryMax: 40000 },
    { remoteAddress: '203.0.113.66', cookie: validationCookie },
  )
  assert.equal(badSalary.statusCode, 422)
  assert.ok(badSalary.json().fields.salaryMin)

  const badType = await post(
    '/api/jobs',
    { ...buildListingPayload(jobValues(), null), employmentType: 'freelance' },
    { remoteAddress: '203.0.113.66', cookie: validationCookie },
  )
  assert.equal(badType.statusCode, 422)
  assert.ok(badType.json().fields.employmentType)
})

// فرم عمومی سایت بدون نشست هم باز است (مثل آگهی کاری)؛ چیزی که مانع انتشار
// می‌شود نقش کاربر است، نه وضعیت اولیه‌ی ردیف: مهمان همیشه pending_review
// می‌گیرد و نویسنده‌اش null می‌ماند تا فقط تأیید بازبین آن را منتشر کند.
test('a guest submission is stored pending_review without an author', async () => {
  const title = `مهمان بدون نشست ${runId}`
  const response = await post(
    '/api/classifieds',
    buildListingPayload(values({ title }), null),
    { remoteAddress: '203.0.113.67', withCookie: false },
  )
  assert.equal(response.statusCode, 201, response.body)
  const receipt = response.json()
  assert.equal(receipt.kind, 'classified')
  assert.equal(receipt.status, 'pending_review')

  const { rows } = await query(
    'SELECT status, published_at, user_id FROM classified_ads WHERE public_token = $1',
    [receipt.statusToken],
  )
  assert.equal(rows[0].status, 'pending_review')
  assert.equal(rows[0].published_at, null, 'مهمان نمی‌تواند آگهی را منتشر کند')
  assert.equal(rows[0].user_id, null, 'نویسندهٔ ناشناس null می‌ماند')
})

test('the submission endpoint rate limits with a clean 429', async () => {
  const remoteAddress = '203.0.113.68'
  const limitCookie = await createUser('limit', remoteAddress)
  let limited = null

  for (let index = 0; index < 7; index += 1) {
    const response = await post(
      '/api/classifieds',
      buildListingPayload(values({ title: `محدودیت ${index} ${runId}`, priceAmount: '' }), null),
      { remoteAddress, cookie: limitCookie },
    )
    if (response.statusCode === 429) {
      limited = response
      break
    }
    assert.equal(response.statusCode, 201, response.body)
  }

  assert.ok(limited, 'درخواست اضافه باید ۴۲۹ بگیرد')
  assert.equal(limited.json().code, 'rate_limited')
  assert.equal(JSON.stringify(limited.json()).includes('at '), false, 'پاسخ هیچ stack ندارد')
  assert.ok(limited.headers['retry-after'])
})
