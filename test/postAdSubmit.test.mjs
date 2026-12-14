import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import {
  buildAdRequestPayload,
  validateAdRequestForm,
} from '../../frontend/src/lib/adRequestForm.ts'

// مسیر واقعی فرم `/advertise`: فرم فقط تماس می‌گیرد و جایگاه/قالب بعد از تماس در
// پنل تعیین می‌شود. اعتبارسنجی سمت کلاینت باید همان چیزی باشد که سرور می‌پذیرد و
// خطاهای واقعی سرور (۴۲۲/۴۲۹ و تکراری) قابل نمایش باشند.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const COMPANY = `PostAd ${runId}`
const EMAIL = `post-ad-${runId}@example.test`

let app

function formValues(overrides = {}) {
  return {
    companyName: COMPANY,
    contactName: 'آزمون فرم تبلیغات',
    contactPhone: '',
    contactEmail: EMAIL,
    message: 'لطفاً بعدازظهر تماس بگیرید.',
    ...overrides,
  }
}

function submit(payload, { remoteAddress } = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/ad-requests',
    headers: { origin: ORIGIN },
    remoteAddress,
    payload,
  })
}

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await query('DELETE FROM ad_requests WHERE advertiser_name LIKE $1', [`%${runId}%`])
  await app.close()
  await closePool()
})

test('client validation requires a valid phone or email and rejects bad values', () => {
  const noContact = validateAdRequestForm(formValues({ contactEmail: '', contactPhone: '' }))
  assert.equal(noContact.contactPhone, 'شماره تلفن یا ایمیل را وارد کنید')

  const badEmail = validateAdRequestForm(formValues({ contactEmail: 'not-an-email' }))
  assert.equal(badEmail.contactEmail, 'ایمیل معتبر نیست')

  const badPhone = validateAdRequestForm(formValues({ contactPhone: 'abc' }))
  assert.equal(badPhone.contactPhone, 'شماره تماس معتبر نیست')

  const valid = validateAdRequestForm(formValues())
  assert.deepEqual(valid, {}, 'فرم معتبر هیچ خطایی ندارد')

  const phoneOnly = validateAdRequestForm(formValues({ contactEmail: '', contactPhone: '+46 70 123 45 67' }))
  assert.deepEqual(phoneOnly, {}, 'فقط تلفن هم کافی است')
})

test('a filled contact form creates a pending row without placement or creative fields', async () => {
  const values = formValues({
    companyName: `  ${COMPANY}  `,
    contactEmail: `  ${EMAIL.toUpperCase()}  `,
    message: '   ',
  })
  const payload = buildAdRequestPayload(values)

  assert.equal(payload.advertiserName, COMPANY, 'فاصله‌های اضافه حذف می‌شوند')
  assert.equal(payload.contactEmail, EMAIL, 'ایمیل lowercase می‌شود')
  assert.equal(payload.message, null, 'پیام خالی null است، نه رشته خالی')

  const response = await submit(payload, { remoteAddress: '203.0.113.41' })
  assert.equal(response.statusCode, 201, response.body)
  const receipt = response.json()

  assert.equal(receipt.status, 'pending')
  assert.equal(receipt.duplicate, false)
  assert.equal(receipt.placement, null, 'فرم تماس جایگاه نمی‌فرستد')
  assert.match(receipt.statusToken, /^[0-9a-f-]{36}$/i, 'توکن پیگیری برمی‌گردد')

  const rows = await query(
    `SELECT advertiser_name, contact_name, contact_email, contact_phone, message,
            placement_code, type, title, target_url, status
       FROM ad_requests WHERE id = $1`,
    [receipt.id],
  )
  assert.equal(rows.rowCount, 1, 'یک ردیف در صف بازبینی ساخته شد')
  const row = rows.rows[0]
  assert.equal(row.advertiser_name, COMPANY)
  assert.equal(row.contact_name, 'آزمون فرم تبلیغات')
  assert.equal(row.contact_email, EMAIL)
  assert.equal(row.contact_phone, null)
  assert.equal(row.message, null)
  assert.equal(row.placement_code, null)
  assert.equal(row.type, null)
  assert.equal(row.target_url, null)
  assert.equal(row.status, 'pending')

  const status = await app.inject({
    method: 'GET',
    url: `/api/ad-requests/status/${receipt.statusToken}`,
    remoteAddress: '203.0.113.41',
  })
  assert.equal(status.statusCode, 200)
  assert.equal(status.json().status, 'pending', 'توکن برگشتی صفحه پیگیری را باز می‌کند')
  assert.equal(status.json().placementLabel, null, 'پیگیری بدون جایگاه هم کار می‌کند')
})

test('a phone-only request is stored and keeps the phone for the panel', async () => {
  const response = await submit(
    buildAdRequestPayload(
      formValues({
        companyName: `PostAd Phone ${runId}`,
        contactEmail: '',
        contactPhone: '+46 70 987 65 43',
      }),
    ),
    { remoteAddress: '203.0.113.42' },
  )
  assert.equal(response.statusCode, 201, response.body)

  const rows = await query('SELECT contact_email, contact_phone FROM ad_requests WHERE id = $1', [
    response.json().id,
  ])
  assert.equal(rows.rows[0].contact_email, null)
  assert.equal(rows.rows[0].contact_phone, '+46 70 987 65 43')
})

test('a repeated submission is flagged as duplicate', async () => {
  const sender = `post-ad-dup-${runId}@example.test`
  const first = await submit(buildAdRequestPayload(formValues({ contactEmail: sender })), {
    remoteAddress: '203.0.113.43',
  })
  assert.equal(first.statusCode, 201, first.body)
  assert.equal(first.json().duplicate, false)

  const second = await submit(buildAdRequestPayload(formValues({ contactEmail: sender })), {
    remoteAddress: '203.0.113.43',
  })
  assert.equal(second.statusCode, 201, second.body)
  assert.equal(second.json().duplicate, true, 'UI با همین پرچم هشدار تکراری نشان می‌دهد')
  assert.match(second.json().message, /مشابه/)
})

test('server validation errors come back per field so the form can show them', async () => {
  const noContact = await submit(
    buildAdRequestPayload(
      formValues({ companyName: `PostAd Bad ${runId}`, contactEmail: '', contactPhone: '' }),
    ),
    { remoteAddress: '203.0.113.44' },
  )
  assert.equal(noContact.statusCode, 422)
  assert.equal(noContact.json().code, 'validation_failed')
  assert.ok(noContact.json().fields.contactPhone, JSON.stringify(noContact.json()))

  const badEmail = await submit(
    buildAdRequestPayload(
      formValues({ companyName: `PostAd Bad ${runId}`, contactEmail: 'not-an-email' }),
    ),
    { remoteAddress: '203.0.113.44' },
  )
  assert.equal(badEmail.statusCode, 422)
  assert.ok(badEmail.json().fields.contactEmail)
})

test('required, oversized and unknown fields are rejected by the server', async () => {
  const base = buildAdRequestPayload(formValues())

  const noName = await submit({ ...base, contactName: '' }, { remoteAddress: '203.0.113.46' })
  assert.equal(noName.statusCode, 422)
  assert.ok(noName.json().fields.contactName, JSON.stringify(noName.json()))

  const noCompany = await submit({ ...base, advertiserName: '' }, {
    remoteAddress: '203.0.113.46',
  })
  assert.equal(noCompany.statusCode, 422)
  assert.ok(noCompany.json().fields.advertiserName)

  const oversizedMessage = await submit({ ...base, message: 'x'.repeat(1001) }, {
    remoteAddress: '203.0.113.46',
  })
  assert.equal(oversizedMessage.statusCode, 422)
  assert.ok(oversizedMessage.json().fields.message)

  const unknownField = await submit({ ...base, unexpected: 'value' }, {
    remoteAddress: '203.0.113.46',
  })
  assert.equal(unknownField.statusCode, 422, 'کلید ناشناخته پذیرفته نمی‌شود')
  assert.equal(unknownField.json().code, 'validation_failed')
})

test('the public submission endpoint rate limits with a clean 429', async () => {
  const remoteAddress = '203.0.113.45'
  let limited = null
  for (let index = 0; index < 12; index += 1) {
    const response = await submit(
      buildAdRequestPayload(
        formValues({
          companyName: `PostAd Rate ${runId}`,
          contactEmail: `post-ad-rate-${runId}-${index}@example.test`,
        }),
      ),
      { remoteAddress },
    )
    if (response.statusCode === 429) {
      limited = response
      break
    }
    assert.equal(response.statusCode, 201, response.body)
  }

  assert.ok(limited, 'درخواست اضافه باید ۴۲۹ بگیرد')
  assert.equal(limited.json().code, 'rate_limited')
  assert.equal(typeof limited.json().message, 'string')
  assert.equal(JSON.stringify(limited.json()).includes('at '), false, 'پاسخ هیچ stack ندارد')
  assert.ok(limited.headers['retry-after'], 'Retry-After برای نمایش به کاربر هست')
})
