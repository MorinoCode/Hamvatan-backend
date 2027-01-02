import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import test, { after, afterEach, before } from 'node:test'
import sharp from 'sharp'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closePool, query } from '../src/db/pool.js'
import { downloadRemoteImage } from '../src/lib/ingestImage.js'
import { normalizePhone } from '../src/lib/listingSubmission.js'
import {
  assertEmailLinkEnabled,
  generateEmailManageToken,
  signManageToken,
  verifyManageToken,
} from '../src/lib/manageToken.js'
import {
  assertCreativeImageFits,
  formatImageRatio,
  imageRuleFailure,
  loadPlacementImageRules,
  mapPlacementImageRules,
} from '../src/lib/placementImageRules.js'
import { toAdminNews, toClassifiedItem } from '../src/lib/serialize.js'

// پوشش شکاف‌های lib: توکن مدیریت RSA، قواعد تصویر جایگاه، سریالایزر، تلفن،
// دانلود با hostname و ویرایش آگهی منقضی.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const email = `cov-gaps-lib-${runId}@example.test`
const SETTINGS = { maxBytes: 64 * 1024, timeoutMs: 2000, maxWidth: 1600, quality: 80 }

let app
let server
let base
let png
const originalJwt = config.jwt

before(async () => {
  app = await buildApp({ logger: false })
  png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#fecc00' } }).png().toBuffer()
  server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'image/png', connection: 'close' })
    res.end(png)
  })
  await new Promise((resolve) => server.listen({ port: 0, host: '::', ipv6Only: false }, resolve))
  base = server.address().port
})

// several tests swap config.jwt; restore it even when an assertion fails.
afterEach(() => {
  config.jwt = originalJwt
})

after(async () => {
  config.jwt = originalJwt
  if (server) await new Promise((resolve) => server.close(resolve))
  await query('DELETE FROM job_ads WHERE contact_email = $1', [email])
  await app?.close()
  await closePool()
})

function withKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  config.jwt = { privateKey, publicKey }
  return { privateKey, publicKey }
}

// ---------- manageToken ----------

test('assertEmailLinkEnabled throws 501 unless both RSA keys are configured', () => {
  for (const jwt of [undefined, { privateKey: 'k' }, { publicKey: 'k' }]) {
    config.jwt = jwt
    assert.throws(() => assertEmailLinkEnabled(), (e) => e.statusCode === 501 && e.code === 'email_link_disabled')
  }
  config.jwt = { privateKey: 'a', publicKey: 'b' }
  assert.doesNotThrow(() => assertEmailLinkEnabled())
})

test('manage token: sign/verify round trip and rejection of malformed, tampered, expired and premature tokens', () => {
  withKeys()
  const token = signManageToken({ sub: '1', exp: Math.floor(Date.now() / 1000) + 60 })
  const ok = verifyManageToken(token)
  assert.equal(ok.valid, true)
  assert.equal(ok.payload.sub, '1')
  assert.ok(ok.payload.iat)

  assert.deepEqual(verifyManageToken('a.b'), { valid: false, error: 'Invalid token format' })

  const [h, , s] = token.split('.')
  const forged = Buffer.from(JSON.stringify({ sub: '2' })).toString('base64url')
  assert.deepEqual(verifyManageToken(`${h}.${forged}.${s}`), { valid: false, error: 'Invalid signature' })

  const expired = signManageToken({ exp: Math.floor(Date.now() / 1000) - 10 })
  assert.deepEqual(verifyManageToken(expired), { valid: false, error: 'Token expired' })

  const early = signManageToken({ nbf: Math.floor(Date.now() / 1000) + 1000 })
  assert.deepEqual(verifyManageToken(early), { valid: false, error: 'Token not yet valid' })

  // کلید عمومی خراب → خطای verify در catch گرفته می‌شود.
  config.jwt = { ...config.jwt, publicKey: 'not a key' }
  assert.deepEqual(verifyManageToken(token), { valid: false, error: 'Invalid token' })
})

test('manage token: without config.jwt the fallback PEM wrappers are used and fail safely', () => {
  config.jwt = undefined
  assert.throws(() => signManageToken({ sub: '1' }))
  assert.deepEqual(verifyManageToken('x.y.z'), { valid: false, error: 'Invalid token' })
})

test('email manage token signs and verifies with expected email_manage_link payload', () => {
  withKeys()
  const emailToken = generateEmailManageToken('42', 'job', 'a@b.test')
  const verified = verifyManageToken(emailToken)
  assert.equal(verified.valid, true)
  assert.equal(verified.payload.sub, '42')
  assert.equal(verified.payload.kind, 'job')
  assert.equal(verified.payload.email, 'a@b.test')
  assert.equal(verified.payload.type, 'email_manage_link')
  assert.ok(verified.payload.exp - verified.payload.iat >= 3500)
})

// ---------- listingSubmission.normalizePhone ----------

test('normalizePhone handles empty, non-digit, 00-prefixed, 46-prefixed, national 0 and bare numbers', () => {
  assert.equal(normalizePhone(''), null)
  assert.equal(normalizePhone(null), null)
  assert.equal(normalizePhone('abc-()'), null)
  assert.equal(normalizePhone('0046 70 123 45 67'), '+46701234567')
  assert.equal(normalizePhone('+46 70 123 45 67'), '+46701234567')
  assert.equal(normalizePhone('070-123 45 67'), '+46701234567')
  assert.equal(normalizePhone('701234567'), '+46701234567')
})

// ---------- serialize ----------

test('toAdminNews exposes ingest block with null fallbacks for missing optional fields', () => {
  const out = toAdminNews({ id: 1, slug: 's', title: 't', external_id: 'ext-1' })
  assert.deepEqual(out.ingest, {
    clientName: null,
    externalId: 'ext-1',
    sourceName: null,
    originalLanguage: null,
    originalTitle: null,
    originalPublishedAt: null,
    imageCredit: null,
  })
  const full = toAdminNews({
    id: 1, slug: 's', title: 't', external_id: 'e', ingest_client_name: 'c',
    ingest_source_name: 'src', original_language: 'sv', original_title: 'ot',
  })
  assert.equal(full.ingest.sourceName, 'src')
  assert.equal(full.ingest.originalLanguage, 'sv')
  assert.equal(full.ingest.originalTitle, 'ot')
})

test('toClassifiedItem includes image only when it has a url', () => {
  const base = { id: 1, slug: 's', title: 't', category_slug: 'c', description: 'd', price_type: 'negotiable', price_amount: null }
  assert.equal(toClassifiedItem(base).image, undefined)
  assert.equal(toClassifiedItem({ ...base, image: null }).image, undefined)
  assert.equal(toClassifiedItem({ ...base, image: { width: 1, height: 2 } }).image, undefined)
  assert.deepEqual(toClassifiedItem({ ...base, image: { url: '/u.webp', width: 640, height: 480 } }).image, {
    url: '/u.webp', width: 640, height: 480,
  })
})

// ---------- placementImageRules ----------

const RULE = { aspectRatio: 2, minWidth: 200, minHeight: 100, tolerance: 0.05 }
const PL = { id: 1, code: 'home_top', label_fa: 'بالای خانه' }

test('mapPlacementImageRules groups numeric rules by placement and slug; loadPlacementImageRules short-circuits on empty ids', async () => {
  const map = mapPlacementImageRules([
    { placement_id: '1', type: 'banner', aspect_ratio: '3.00', min_width: '10', min_height: '5', tolerance: '0.1' },
    { placement_id: 1, type: 'sponsored_card', aspect_ratio: 1, min_width: 1, min_height: 1, tolerance: 0 },
  ])
  assert.deepEqual(map.get(1).banner, { aspectRatio: 3, minWidth: 10, minHeight: 5, tolerance: 0.1 })
  assert.ok(map.get(1)['sponsored-card'])
  assert.equal((await loadPlacementImageRules({ query: () => assert.fail('no query') }, [])).size, 0)
  const loaded = await loadPlacementImageRules(
    { query: async (sql, params) => ({ rows: [{ placement_id: 2, type: 'banner', aspect_ratio: 2, min_width: 1, min_height: 1, tolerance: 0 }], params }) },
    [2],
  )
  assert.equal(loaded.get(2).banner.aspectRatio, 2)
})

test('imageRuleFailure reports ratio, size or both, and ignores missing rule or dimensions', () => {
  assert.equal(formatImageRatio(1.777), '1.78:1')
  assert.equal(imageRuleFailure(PL, null, { imageWidth: 1, imageHeight: 1 }), null)
  assert.equal(imageRuleFailure(PL, RULE, {}), null)
  assert.equal(imageRuleFailure(PL, RULE, { imageWidth: 400, imageHeight: 0 }), null)
  assert.equal(imageRuleFailure(PL, RULE, { imageWidth: 400, imageHeight: 200 }), null)

  const sizeOnly = imageRuleFailure(PL, RULE, { imageWidth: 100, imageHeight: 50 })
  assert.match(sizeOnly, /ابعاد 100×50 کمتر از حداقل 200×100/)
  assert.doesNotMatch(sizeOnly, /نسبت تصویر/)

  const both = imageRuleFailure({ id: 2, code: 'x_code' }, RULE, { imageWidth: 90, imageHeight: 90 })
  assert.match(both, /نسبت تصویر 1\.00:1/)
  assert.match(both, /ابعاد 90×90/)
  assert.match(both, /«x_code» \(x_code\)/)

  const ratioOnly = imageRuleFailure(PL, RULE, { imageWidth: 300, imageHeight: 300 })
  assert.match(ratioOnly, /نسبت تصویر/)
  assert.doesNotMatch(ratioOnly, /ابعاد/)
})

test('assertCreativeImageFits skips non-image cases, fails closed without rules, and reports rule violations', () => {
  const rules = new Map([[1, { banner: RULE }]])
  const good = { imageUrl: '/i.webp', imageWidth: 400, imageHeight: 200 }
  assert.doesNotThrow(() => assertCreativeImageFits([PL], rules, 'banner', {}))
  assert.doesNotThrow(() => assertCreativeImageFits([PL], rules, 'text-link', good))
  assert.doesNotThrow(() => assertCreativeImageFits([PL], rules, 'banner', good))

  assert.throws(
    () => assertCreativeImageFits([PL, { id: 9, code: 'nolabel' }], rules, 'banner', good),
    (e) => e.statusCode === 422 && e.code === 'image_rule_failed' && /«nolabel» \(nolabel\)/.test(e.fields.imageUrl),
  )
  assert.throws(
    () => assertCreativeImageFits([PL], rules, 'sponsored-card', good),
    (e) => /ثبت نشده است/.test(e.message) && /بالای خانه/.test(e.message),
  )
  assert.throws(
    () => assertCreativeImageFits([PL], rules, 'banner', { imageUrl: '/i.webp', imageWidth: 50, imageHeight: 50 }),
    (e) => e.code === 'image_rule_failed' && /با قواعد این جایگاه نمی‌خواند/.test(e.fields.imageUrl),
  )
})

// ---------- ingestImage (hostname lookup path) ----------

test('downloadRemoteImage resolves hostnames through the guarded lookup (autoSelectFamily on and off)', async () => {
  const opts = { isAllowedAddress: () => true }
  const url = `http://localhost:${base}/a.png`
  const prev = net.getDefaultAutoSelectFamily()
  try {
    for (const flag of [true, false]) {
      net.setDefaultAutoSelectFamily(flag)
      // server listens dual-stack, so localhost must succeed via ::1 or 127.0.0.1.
      const buf = await downloadRemoteImage(url, SETTINGS, opts)
      assert.ok(buf.equals(png), `autoSelectFamily=${flag}`)
    }
  } finally {
    net.setDefaultAutoSelectFamily(prev)
  }
})

test('downloadRemoteImage blocks hostnames resolving to disallowed addresses and fails on unresolvable hosts', async () => {
  await assert.rejects(downloadRemoteImage(`http://localhost:${base}/a.png`, SETTINGS), { code: 'blocked_address' })
  await assert.rejects(downloadRemoteImage('http://no-such-host.invalid/a.png', SETTINGS), { code: 'download_failed' })
})

test('downloadRemoteImage over https against a plain-http server fails as download_failed', async () => {
  await assert.rejects(
    downloadRemoteImage(`https://127.0.0.1:${base}/a.png`, SETTINGS, { isAllowedAddress: () => true }),
    { code: 'download_failed' },
  )
})

// ---------- listingManagement: edit of an expired listing ----------

test('editing an expired job renews its expiry and returns it to pending_review', async () => {
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.191',
    payload: { displayName: 'آزمون انقضا', email, password: 'ExpiryUser123!' },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  const sid = signup.cookies.find((c) => c.name === config.session.cookieName)?.value
  const userId = signup.json().user.id

  try {
    const created = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: {
        origin: ORIGIN,
        'content-type': 'application/json',
        cookie: `${config.session.cookieName}=${sid}`,
      },
      payload: {
        title: `آگهی منقضی ${runId}`,
        description: 'شرح کامل موقعیت شغلی برای آزمون ویرایش آگهی منقضی',
        categorySlug: 'it',
        employmentType: 'full-time',
        companyName: 'شرکت آزمون انقضا',
        contactEmail: email,
      },
    })
    assert.equal(created.statusCode, 201, created.body)
    const { id, statusToken } = created.json()
    await query(`UPDATE job_ads SET expires_at = now() - interval '2 days' WHERE id = $1`, [id])

    const status = await app.inject({ method: 'GET', url: `/api/jobs/status/${statusToken}`, headers: { origin: ORIGIN } })
    assert.equal(status.statusCode, 200, status.body)
    const edited = await app.inject({
      method: 'PATCH',
      url: `/api/jobs/status/${statusToken}`,
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      payload: { ...status.json().content, title: `ویرایش منقضی ${runId}` },
    })
    assert.equal(edited.statusCode, 200, edited.body)

    const { rows } = await query('SELECT status, expires_at FROM job_ads WHERE id = $1', [id])
    assert.equal(rows[0].status, 'pending_review')
    assert.ok(new Date(rows[0].expires_at).getTime() > Date.now() + 25 * 86400 * 1000)
  } finally {
    await query('DELETE FROM users WHERE id = $1', [userId])
  }
})
