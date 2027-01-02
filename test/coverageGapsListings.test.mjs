import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test, { after, afterEach, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closePool, query } from '../src/db/pool.js'

// بستن شکاف‌های پوشش در مسیرهای آگهی: ابعاد واقعی تصویر، لینک مدیریت ایمیلی
// (rotate / email-link / exchange برای آگهی متفرقه و شغل)، ۳۰۴ تبلیغات و ۴۰۴ شناسهٔ عددی کسب‌وکار.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const classifiedEmail = `gaps-cls-${runId}@example.test`
const jobEmail = `gaps-job-${runId}@example.test`
const originalJwt = config.jwt
const uploadedFiles = []
let app
let authCookie = ''
let authUserId = null
let ipCounter = 0

const nextIp = () => `198.51.100.${(++ipCounter % 250) + 1}`

function api(method, url, body) {
  return app.inject({
    method,
    url,
    remoteAddress: nextIp(),
    headers: {
      origin: ORIGIN,
      ...(authCookie ? { cookie: authCookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  })
}

async function createClassified(overrides = {}) {
  const response = await api('POST', '/api/classifieds', {
    title: `آگهی شکاف ${runId}`,
    description: 'توضیح کامل آگهی متفرقه برای آزمون بستن شکاف پوشش',
    categorySlug: 'housing',
    citySlug: 'stockholm',
    priceType: 'fixed',
    priceAmount: 5000,
    contactName: 'آزمون شکاف',
    contactEmail: classifiedEmail,
    contactPhone: '0700000000',
    ...overrides,
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json()
}

async function createJob() {
  const response = await api('POST', '/api/jobs', {
    title: `شغل شکاف ${runId}`,
    description: 'شرح کامل موقعیت شغلی برای آزمون بستن شکاف پوشش',
    categorySlug: 'it',
    citySlug: 'stockholm',
    employmentType: 'full-time',
    companyName: 'شرکت آزمون شکاف',
    contactEmail: jobEmail,
    applyUrl: 'https://example.test/apply',
    salaryMin: 30000,
    salaryMax: 40000,
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json()
}

function pngBuffer(width, height) {
  const buffer = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0)
  buffer.writeUInt32BE(13, 8)
  buffer.write('IHDR', 12, 'ascii')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

before(async () => {
  app = await buildApp({ logger: false })
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    remoteAddress: nextIp(),
    headers: { origin: ORIGIN },
    payload: { displayName: 'آزمون شکاف', email: `gaps-auth-${runId}@example.test`, password: 'GapsUser123!' },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  const sid = signup.cookies.find((c) => c.name === config.session.cookieName)?.value
  authCookie = `${config.session.cookieName}=${sid}`
  authUserId = signup.json().user.id
})

// several tests swap config.jwt; restore it even when an assertion fails.
afterEach(() => {
  config.jwt = originalJwt
})

after(async () => {
  config.jwt = originalJwt
  await query('DELETE FROM notification_outbox WHERE recipient = ANY($1::text[])', [[classifiedEmail, jobEmail]])
  await query('DELETE FROM classified_ads WHERE contact_email = $1', [classifiedEmail])
  await query('DELETE FROM job_ads WHERE contact_email = $1', [jobEmail])
  if (authUserId) await query('DELETE FROM users WHERE id = $1', [authUserId])
  await Promise.all(uploadedFiles.map((file) => unlink(file).catch(() => {})))
  await app?.close()
  await closePool()
})

test('classified image dimensions come from the uploaded file, not the client', async () => {
  await mkdir(config.uploads.dir, { recursive: true })
  const fileName = `${randomUUID()}.png`
  const filePath = path.join(config.uploads.dir, fileName)
  uploadedFiles.push(filePath)
  await writeFile(filePath, pngBuffer(640, 480))

  const receipt = await createClassified({
    imageUrl: `/api/media/classifieds/${fileName}`,
    imageWidth: 10,
    imageHeight: 10,
  })

  const { rows } = await query(
    `SELECT i.width, i.height FROM classified_ad_images i
       JOIN classified_ads a ON a.id = i.ad_id WHERE a.public_token = $1`,
    [receipt.statusToken],
  )
  assert.equal(rows.length, 1)
  assert.deepEqual({ width: rows[0].width, height: rows[0].height }, { width: 640, height: 480 })
})

test('classified image keeps client dimensions when the referenced upload file is missing', async () => {
  const receipt = await createClassified({
    imageUrl: `/api/media/classifieds/${randomUUID()}.png`,
    imageWidth: 800,
    imageHeight: 600,
  })

  const { rows } = await query(
    `SELECT i.width, i.height FROM classified_ad_images i
       JOIN classified_ads a ON a.id = i.ad_id WHERE a.public_token = $1`,
    [receipt.statusToken],
  )
  assert.equal(rows.length, 1)
  assert.deepEqual({ width: rows[0].width, height: rows[0].height }, { width: 800, height: 600 })
})

test('rotate rejects a malformed token for classifieds and jobs', async () => {
  for (const base of ['/api/classifieds', '/api/jobs']) {
    const response = await api('POST', `${base}/status/not-a-token/rotate`)
    assert.equal(response.statusCode, 404, base)
    assert.equal(response.json().code, 'not_found', base)
  }
})

test('email-link and exchange are disabled (501) without RSA keys', async () => {
  config.jwt = undefined
  const link = await api('POST', `/api/classifieds/status/${randomUUID()}/email-link`)
  assert.equal(link.statusCode, 501)
  assert.equal(link.json().code, 'email_link_disabled')
  const exchange = await api('POST', '/api/jobs/status/email-token/exchange', { emailToken: 'x'.repeat(60) })
  assert.equal(exchange.statusCode, 501)
})

for (const kind of ['classified', 'job']) {
  const base = kind === 'job' ? '/api/jobs' : '/api/classifieds'
  const email = kind === 'job' ? jobEmail : classifiedEmail
  const table = kind === 'job' ? 'job_ads' : 'classified_ads'

  test(`${kind}: email manage link flow with RSA keys enabled`, async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 1024,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    config.jwt = { publicKey, privateKey }

    const receipt = kind === 'job' ? await createJob() : await createClassified()
    const token = receipt.statusToken

    const badPattern = await api('POST', `${base}/status/not-a-token/email-link`)
    assert.ok([400, 404].includes(badPattern.statusCode))

    // بدون ایمیل تماس => ۴۰۰
    await query(`UPDATE ${table} SET contact_email = NULL WHERE public_token = $1`, [token])
    const noEmail = await api('POST', `${base}/status/${token}/email-link`)
    assert.equal(noEmail.statusCode, 400)
    assert.equal(noEmail.json().code, 'no_contact_email')
    await query(`UPDATE ${table} SET contact_email = $2 WHERE public_token = $1`, [token, email])

    const sent = await api('POST', `${base}/status/${token}/email-link`)
    assert.equal(sent.statusCode, 200)
    assert.equal(sent.json().ok, true)
    const { rows } = await query(
      `SELECT payload FROM notification_outbox WHERE recipient = $1 AND template = 'manage_link'
        ORDER BY id DESC LIMIT 1`,
      [email],
    )
    assert.equal(rows.length, 1)
    const emailToken = rows[0].payload.manageUrl.split('/').pop()
    assert.ok(emailToken.length >= 50)

    const exchanged = await api('POST', `${base}/status/email-token/exchange`, { emailToken })
    assert.equal(exchanged.statusCode, 200)
    assert.equal(exchanged.json().expiresIn, '30 days')
    assert.match(
      exchanged.json().token,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    )

    // توکن جدید (UUID) باید مستقیماً در مسیرهای /status/:token کار کند
    const fetchedWithNewToken = await api('GET', `${base}/status/${exchanged.json().token}`)
    assert.equal(fetchedWithNewToken.statusCode, 200)
    assert.equal(fetchedWithNewToken.json().kind, kind)

    // (کلید ۱۰۲۴بیتی تا توکن زیر سقف ۵۰۰ نویسهٔ اسکیما بماند)
    // توکن مدیریت (نه ایمیلی) برای تبادل پذیرفته نمی‌شود.
    const wrongType = await api('POST', `${base}/status/email-token/exchange`, {
      emailToken: exchanged.json().token,
    })
    assert.equal(wrongType.statusCode, 400)
    assert.equal(wrongType.json().code, 'invalid_email_token')

    const garbage = await api('POST', `${base}/status/email-token/exchange`, { emailToken: 'g'.repeat(60) })
    assert.equal(garbage.statusCode, 400)
    assert.equal(garbage.json().code, 'invalid_email_token')

    config.jwt = originalJwt
  })
}

test('GET /api/ads answers 304 when If-None-Match matches the ETag', async () => {
  const first = await app.inject({ method: 'GET', url: '/api/ads?placements=gaps-missing-code' })
  assert.equal(first.statusCode, 200)
  const etag = first.headers.etag
  assert.ok(etag)

  const second = await app.inject({
    method: 'GET',
    url: '/api/ads?placements=gaps-missing-code',
    headers: { 'if-none-match': etag },
  })
  assert.equal(second.statusCode, 304)
  assert.equal(second.body, '')
})

test('GET /api/businesses/:numericId returns plain 404 when the id does not exist', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/businesses/2147483000' })
  assert.equal(response.statusCode, 404)
  assert.equal(response.json().code, 'not_found')
})
