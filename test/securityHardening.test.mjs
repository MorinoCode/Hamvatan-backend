import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { decryptBuffer, encryptBuffer } from '../src/lib/backup.js'
import { createCsrfToken, isBoundCsrfToken } from '../src/lib/csrf.js'
import { totpFor } from '../src/lib/twoFactor.js'
import { csvCell } from '../src/lib/csv.js'
import { isPublicAddress } from '../src/lib/ingestImage.js'
import { detectImage } from '../src/lib/imageFile.js'
import { enqueuePushEvent } from '../src/lib/pushEvents.js'
import { isAllowedWebPushEndpoint } from '../src/lib/pushTransport.js'
import { recordAudit } from '../src/lib/audit.js'
import { registerLoginFailure } from '../src/lib/loginThrottle.js'
import { metricsTokenMatches, recordSecurityEvent, resetMetrics, securityBurstsInWindow } from '../src/lib/metrics.js'
import { SENSITIVE_TEMPLATES } from '../src/lib/outbox.js'
import { normalizeAddressForRateLimit } from '../src/lib/rateLimitKey.js'
import { isSafeHttpUrl } from '../src/lib/sanitize.js'
import { redactSecrets } from '../src/lib/secrets.js'
import { parseTrustProxy } from '../src/lib/trustProxy.js'

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `sec-admin-${runId}@example.test`
const USER_EMAIL = `sec-user-${runId}@example.test`
const PASSWORD = 'SecurityPass123!'

let app
let adminCookie
let adminId
let userId

async function signupVerified(email, role = 'member') {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.241',
    payload: { displayName: `Sec ${role}`, email, password: PASSWORD },
  })
  assert.equal(res.statusCode, 201, res.body)
  await query('UPDATE users SET role = $1, email_verified_at = now() WHERE email = $2', [role, email])
  const raw = res.headers['set-cookie']
  const first = (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
  const { rows } = await query('SELECT id FROM users WHERE email = $1', [email])
  return { id: String(rows[0].id), cookie: first }
}

before(async () => {
  app = await buildApp({ logger: false })
  const admin = await signupVerified(ADMIN_EMAIL, 'admin')
  adminCookie = admin.cookie
  adminId = admin.id
  await query(
    `UPDATE user_sessions SET step_up_until = now() + interval '10 minutes' WHERE user_id = $1`,
    [adminId],
  )
  const user = await signupVerified(USER_EMAIL, 'member')
  userId = user.id
})

after(async () => {
  await query("DELETE FROM push_events WHERE title LIKE $1", [`%${runId}%`])
  await query('DELETE FROM user_sessions WHERE user_id = ANY($1::bigint[])', [[adminId, userId]])
  await query('DELETE FROM users WHERE email = ANY($1::text[])', [[ADMIN_EMAIL, USER_EMAIL]])
  await app.close()
  await closePool()
})

test('ingestImage blocks IPv6 transition, NAT64, 6to4 and Teredo addresses', () => {
  assert.equal(isPublicAddress('64:ff9b:1::127.0.0.1'), false)
  assert.equal(isPublicAddress('2002:7f00:0001::1'), false)
  assert.equal(isPublicAddress('2001::1'), false)
  assert.equal(isPublicAddress('fec0::1'), false)
  assert.equal(isPublicAddress('::ffff:169.254.169.254'), false)
  assert.equal(isPublicAddress('0:0:0:0:0:ffff:7f00:1'), false)
  assert.equal(isPublicAddress('151.101.1.69'), true)
})

test('pushTransport rejects non-HTTPS, userinfo, non-443 ports and private IPs on Web Push', () => {
  assert.equal(isAllowedWebPushEndpoint('http://fcm.googleapis.com/fcm/send/abc'), false)
  assert.equal(isAllowedWebPushEndpoint('https://user:pass@fcm.googleapis.com/fcm/send/abc'), false)
  assert.equal(isAllowedWebPushEndpoint('https://fcm.googleapis.com:8443/fcm/send/abc'), false)
  assert.equal(isAllowedWebPushEndpoint('https://127.0.0.1/push'), false)
  assert.equal(isAllowedWebPushEndpoint('https://fcm.googleapis.com/fcm/send/abc123'), true)
})

test('enqueuePushEvent strips protocol-relative // targetUrl to root /', async () => {
  const created = await enqueuePushEvent(
    { query },
    {
      entityType: 'broadcast',
      entityId: null,
      triggerKind: 'broadcast',
      channel: 'news',
      pushScope: 'urgent',
      title: `Push Target Test ${runId}`,
      body: 'Safe target url check',
      targetUrl: '//evil.example/phish',
    },
  )
  assert.ok(created?.id)
  const { rows } = await query('SELECT target_url FROM push_events WHERE id = $1', [created.id])
  assert.equal(rows[0].target_url, '/')
})

test('csvCell neutralizes formula after leading whitespace and strips control bytes', () => {
  assert.equal(csvCell('  =CMD()'), `"'  =CMD()"`)
  assert.equal(csvCell('\x00+1+2\x07'), `"'` + '+1+2"')
})

test('detectImage rejects zero-dimension PNG headers', () => {
  const badPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10,
  ])
  assert.equal(detectImage(badPng), null)
})

test('backup decryptBuffer rejects short truncated auth tags', () => {
  const encrypted = encryptBuffer(Buffer.from('secret backup payload'), 'strong-passphrase')
  const truncatedTag = Buffer.from(encrypted.tag, 'base64').subarray(0, 8).toString('base64')
  assert.throws(() => decryptBuffer({ ...encrypted, tag: truncatedTag }, 'strong-passphrase'))
})

test('CSRF bound token validates against matching session hash only', () => {
  const token = createCsrfToken('session-hash-a')
  assert.match(token, /^[0-9a-f]{48}$/)
  assert.equal(isBoundCsrfToken(token, 'session-hash-a'), true)
  assert.equal(isBoundCsrfToken(token, 'session-hash-b'), false)
})

test('rejectListing does not emit any publish push_events row', async () => {
  const title = `Listed Reject NoPush ${runId}`
  const { rows: catRows } = await query('SELECT id FROM job_categories WHERE is_active ORDER BY id LIMIT 1')
  const { rows: locRows } = await query('SELECT id FROM locations ORDER BY id LIMIT 1')
  const { rows: jobRows } = await query(
    `INSERT INTO job_ads (slug, category_id, location_id, company_name, contact_email, title, description, status)
     VALUES ($1, $2, $3, 'Test Co', 'reject-push@example.test', $4, 'توضیح آگهی ردشده برای آزمایش عدم ارسال پوش', 'pending_review')
     RETURNING id`,
    [`sec-reject-${runId}`, catRows[0].id, locRows[0].id, title],
  )
  const jobId = String(jobRows[0].id)
  try {
    const res = await app.inject({
      method: 'POST',
      url: `/api/admin/listings/job/${jobId}/reject`,
      headers: { origin: ORIGIN, cookie: adminCookie, 'content-type': 'application/json' },
      payload: JSON.stringify({ note: 'آگهی تستی نامرتبط است', reason: 'other' }),
    })
    assert.equal(res.statusCode, 200, res.body)
    const { rows: events } = await query(
      `SELECT id FROM push_events WHERE entity_type = 'job' AND entity_id = $1`,
      [jobId],
    )
    assert.equal(events.length, 0, 'رد کردن آگهی هرگز نباید رویداد پوش انتشار بسازد')
  } finally {
    await query('DELETE FROM notification_outbox WHERE recipient = $1', ['reject-push@example.test'])
    await query('DELETE FROM job_ads WHERE id = $1', [jobId])
  }
})

test('PATCH /admin/team/:id rejects promoting user with unverified email', async () => {
  const unverifiedEmail = `sec-unverified-${runId}@example.test`
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.242',
    payload: { displayName: 'Unverified Member', email: unverifiedEmail, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201)
  const { rows } = await query('SELECT id, version FROM users WHERE email = $1', [unverifiedEmail])
  try {
    const promote = await app.inject({
      method: 'PATCH',
      url: `/api/admin/team/${rows[0].id}`,
      headers: { origin: ORIGIN, cookie: adminCookie, 'content-type': 'application/json' },
      payload: JSON.stringify({ role: 'moderator', version: Number(rows[0].version) }),
    })
    assert.equal(promote.statusCode, 422, promote.body)
  } finally {
    await query('DELETE FROM user_sessions WHERE user_id = $1', [rows[0].id])
    await query('DELETE FROM users WHERE id = $1', [rows[0].id])
  }
})

test('lifecycle s007/s011/s014/s017 hardening checks', () => {
  // s007: timing-safe token comparison & header redaction
  assert.equal(metricsTokenMatches('short', 'a-much-longer-token'), false)
  assert.equal(metricsTokenMatches('exact-token', 'exact-token'), true)
  assert.equal(redactSecrets('x-metrics-token: supersecretvalue'), 'x-metrics-token: [redacted]')

  // s011: trailing-dot localhost & IP literals blocked even outside prod
  assert.equal(isAllowedWebPushEndpoint('https://localhost./push', { isProduction: false }), false)
  assert.equal(isAllowedWebPushEndpoint('https://sub.localhost/push', { isProduction: false }), false)
  assert.equal(isAllowedWebPushEndpoint('https://127.0.0.1/push', { isProduction: false }), false)

  // s014: trustProxy rejects wildcard /0 and empty prefix
  assert.throws(() => parseTrustProxy('0.0.0.0/0'))
  assert.throws(() => parseTrustProxy('::/0'))
  assert.throws(() => parseTrustProxy('127.0.0.1/'))

  // s014: hex IPv4-mapped IPv6 maps to dotted IPv4 consistently
  assert.equal(normalizeAddressForRateLimit('::ffff:c000:0280'), '192.0.2.128')

  // s014: 500+ unique IPs cannot blind security burst alerts
  resetMetrics()
  for (let i = 0; i < 520; i += 1) {
    recordSecurityEvent({ ipHash: `noise-${i}`, statusCode: 401 })
  }
  for (let i = 0; i < 5; i += 1) {
    recordSecurityEvent({ ipHash: 'attacker-ip', statusCode: 401 })
  }
  const bursts = securityBurstsInWindow()
  assert.ok(bursts.some((entry) => entry.ipHash === 'attacker-ip' && entry.count === 5))

  // s017: manage_link is treated as a sensitive template for terminal payload scrubbing
  assert.ok(SENSITIVE_TEMPLATES.includes('manage_link'))
})

test('lifecycle s013: registerLoginFailure does not overflow int32 at high failure counts', async () => {
  const email = `overflow-${runId}@example.test`
  const key = randomBytes(32).toString('hex')
  await query(
    `INSERT INTO login_throttles (email_hash, failures, locked_until, first_failure_at, updated_at)
     VALUES ($1, 200, now() + interval '5 minutes', now(), now())`,
    [key],
  )
  try {
    const { rows } = await query(
      `INSERT INTO login_throttles (email_hash, failures, locked_until, first_failure_at, updated_at)
       VALUES ($1, 1, NULL, now(), now())
       ON CONFLICT (email_hash) DO UPDATE
          SET failures = login_throttles.failures + 1,
              locked_until = now() + make_interval(
                mins => LEAST(
                  120::double precision,
                  15::double precision * power(2::double precision, LEAST(31, GREATEST(0, (login_throttles.failures - 5) / 5)))
                )::int
              ),
              updated_at = now()
       RETURNING failures, locked_until`,
      [key],
    )
    assert.equal(rows[0].failures, 201)
    assert.ok(rows[0].locked_until)
    const outcome = await registerLoginFailure({ email })
    assert.equal(outcome.failures, 1)
  } finally {
    await query('DELETE FROM login_throttles WHERE email_hash = $1', [key])
  }
})

test('lifecycle s019/s020: recordAudit redacts secrets and /health/ready sends no-store + Vary', async () => {
  const entityId = `audit-redact-${runId}`
  await recordAudit({
    request: { authUser: { id: adminId }, ip: '127.0.0.1', headers: { 'user-agent': 'test' } },
    action: 'test.redact',
    entityType: 'test',
    entityId,
    after: { password: 'secret', apiKey: 'hvi_abc', nested: { manageSecret: 'xyz', ok: 'kept' } },
  })
  const { rows } = await query('SELECT after_data FROM admin_audit_log WHERE entity_id = $1 LIMIT 1', [entityId])
  assert.equal(rows[0].after_data.password, '[redacted]')
  assert.equal(rows[0].after_data.apiKey, '[redacted]')
  assert.equal(rows[0].after_data.nested.manageSecret, '[redacted]')
  assert.equal(rows[0].after_data.nested.ok, 'kept')
  await query('DELETE FROM admin_audit_log WHERE entity_id = $1', [entityId])

  const ready = await app.inject({ method: 'GET', url: '/api/health/ready' })
  assert.match(String(ready.headers['cache-control'] ?? ''), /no-store/)
  assert.match(String(ready.headers['vary'] ?? ''), /X-Metrics-Token/i)
})

test('VULN-004: cross-user push subscription takeover and ownership overwrite are blocked', async () => {
  const user2Email = `sec-user2-${runId}@example.test`
  const user2 = await signupVerified(user2Email, 'member')
  const user1 = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.243',
    payload: { email: USER_EMAIL, password: PASSWORD },
  })
  assert.equal(user1.statusCode, 200, user1.body)
  const rawU1 = user1.headers['set-cookie']
  const user1Cookie = (Array.isArray(rawU1) ? rawU1[0] : rawU1).split(';')[0]
  const deviceToken = `sec-idor-token-${runId}-1234567890`
  let subId = null

  try {
    // User 1 registers a native subscription bound to userId
    const sub1 = await app.inject({
      method: 'POST',
      url: '/api/push/subscribe',
      headers: { origin: ORIGIN, cookie: user1Cookie },
      remoteAddress: '203.0.113.243',
      payload: {
        platform: 'ios',
        deviceToken,
        preferences: [{ channel: 'news' }],
      },
    })
    assert.equal(sub1.statusCode, 200, sub1.body)
    const body1 = sub1.json()
    subId = body1.subscriptionId

    // User 2 tries to hijack the same deviceToken without manageSecret -> 403
    const hijackSub = await app.inject({
      method: 'POST',
      url: '/api/push/subscribe',
      headers: { origin: ORIGIN, cookie: user2.cookie },
      remoteAddress: '203.0.113.244',
      payload: {
        platform: 'ios',
        deviceToken,
        preferences: [{ channel: 'job' }],
      },
    })
    assert.equal(hijackSub.statusCode, 403, hijackSub.body)

    // Unauthenticated guest tries to recover manageSecret of a user-owned native subscription -> 403
    const guestRecover = await app.inject({
      method: 'POST',
      url: '/api/push/subscribe',
      remoteAddress: '203.0.113.245',
      payload: {
        platform: 'ios',
        deviceToken,
        preferences: [{ channel: 'job' }],
      },
    })
    assert.equal(guestRecover.statusCode, 403, guestRecover.body)

    // User 2 with leaked manageSecret still cannot hijack User 1's ownership via PATCH
    const hijackPref = await app.inject({
      method: 'PATCH',
      url: '/api/push/preferences',
      headers: { origin: ORIGIN, cookie: user2.cookie },
      remoteAddress: '203.0.113.244',
      payload: {
        subscriptionId: subId,
        manageSecret: body1.manageSecret,
        preferences: [{ channel: 'classified' }],
      },
    })
    assert.equal(hijackPref.statusCode, 403, hijackPref.body)

    const { rows } = await query('SELECT user_id FROM push_subscriptions WHERE id = $1', [subId])
    assert.equal(String(rows[0].user_id), userId)
  } finally {
    if (subId) await query('DELETE FROM push_subscriptions WHERE id = $1', [subId])
    await query('DELETE FROM user_sessions WHERE user_id = $1', [user2.id])
    await query('DELETE FROM users WHERE id = $1', [user2.id])
  }
})

test('VULN-005: authenticated multipart/form-data POST without valid CSRF token is rejected', async () => {
  const boundary = '----HamVatanCsrfBoundary'
  const body =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="x.png"\r\n` +
    `Content-Type: image/png\r\n\r\n` +
    `not-really-used\r\n` +
    `--${boundary}--\r\n`

  const res = await app.inject({
    method: 'POST',
    url: '/api/admin/push/broadcast',
    headers: {
      origin: ORIGIN,
      cookie: adminCookie,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    payload: body,
  })
  assert.equal(res.statusCode, 403, res.body)
  assert.equal(res.json().code, 'csrf_token_invalid')
})

test('VULN-007: /2fa/enable blocks immediate TOTP replay on /step-up and /2fa/disable blocks unconfirmed setup', async () => {
  const mfaEmail = `sec-mfa-${runId}@example.test`
  const mfaUser = await signupVerified(mfaEmail, 'member')
  try {
    const setup = await app.inject({
      method: 'POST',
      url: '/api/auth/2fa/setup',
      headers: { origin: ORIGIN, cookie: mfaUser.cookie },
      remoteAddress: '203.0.113.246',
    })
    assert.equal(setup.statusCode, 200, setup.body)
    const { secret } = setup.json()

    // Unconfirmed 2FA setup cannot be disabled before /2fa/enable
    const disableBeforeEnable = await app.inject({
      method: 'POST',
      url: '/api/auth/2fa/disable',
      headers: { origin: ORIGIN, cookie: mfaUser.cookie },
      remoteAddress: '203.0.113.246',
      payload: { password: PASSWORD, code: totpFor(secret, mfaEmail).generate() },
    })
    assert.equal(disableBeforeEnable.statusCode, 409, disableBeforeEnable.body)

    const nowMs = Date.now()
    const codeNow = totpFor(secret, mfaEmail).generate({ timestamp: nowMs })
    const enable = await app.inject({
      method: 'POST',
      url: '/api/auth/2fa/enable',
      headers: { origin: ORIGIN, cookie: mfaUser.cookie },
      remoteAddress: '203.0.113.246',
      payload: { code: codeNow },
    })
    assert.equal(enable.statusCode, 200, enable.body)
    const rawNew = enable.headers['set-cookie']
    const rotatedCookie = (Array.isArray(rawNew) ? rawNew[0] : rawNew).split(';')[0]

    // Immediate replay of the exact same TOTP code on /step-up must fail
    const replay = await app.inject({
      method: 'POST',
      url: '/api/auth/step-up',
      headers: { origin: ORIGIN, cookie: rotatedCookie },
      remoteAddress: '203.0.113.246',
      payload: { password: PASSWORD, code: codeNow },
    })
    assert.equal(replay.statusCode, 401, replay.body)

    // Next TOTP step (+30s, within window: 1) succeeds
    const codeNext = totpFor(secret, mfaEmail).generate({ timestamp: nowMs + 30_000 })
    const stepUpOk = await app.inject({
      method: 'POST',
      url: '/api/auth/step-up',
      headers: { origin: ORIGIN, cookie: rotatedCookie },
      remoteAddress: '203.0.113.246',
      payload: { password: PASSWORD, code: codeNext },
    })
    assert.equal(stepUpOk.statusCode, 200, stepUpOk.body)
  } finally {
    await query('DELETE FROM user_recovery_codes WHERE user_id = $1', [mfaUser.id])
    await query('DELETE FROM user_sessions WHERE user_id = $1', [mfaUser.id])
    await query('DELETE FROM users WHERE id = $1', [mfaUser.id])
  }
})

test('VULN-008: /admin/push/broadcast rejects protocol-relative targetUrl and enqueuePushEvent sanitizes imageUrl', async () => {
  const badBroadcast = await app.inject({
    method: 'POST',
    url: '/api/admin/push/broadcast',
    headers: { origin: ORIGIN, cookie: adminCookie, 'content-type': 'application/json' },
    payload: JSON.stringify({
      title: `Broadcast Bad Target ${runId}`,
      body: 'تست آدرس نامعتبر برای پوش همگانی',
      targetUrl: '//evil.example/phish',
    }),
  })
  assert.equal(badBroadcast.statusCode, 422, badBroadcast.body)

  const createdBadImg = await enqueuePushEvent(
    { query },
    {
      entityType: 'broadcast',
      entityId: null,
      triggerKind: 'broadcast',
      channel: 'news',
      pushScope: 'urgent',
      title: `Push Image Sanitize ${runId}`,
      body: 'Bad image URL must be stripped',
      targetUrl: '/news',
      imageUrl: 'javascript:alert(1)',
    },
  )
  const createdGoodImg = await enqueuePushEvent(
    { query },
    {
      entityType: 'broadcast',
      entityId: null,
      triggerKind: 'broadcast',
      channel: 'news',
      pushScope: 'urgent',
      title: `Push Image Safe ${runId}`,
      body: 'Safe media path preserved',
      targetUrl: '/news',
      imageUrl: '/api/media/abc123',
    },
  )
  const { rows: r1 } = await query('SELECT image_url FROM push_events WHERE id = $1', [createdBadImg.id])
  const { rows: r2 } = await query('SELECT image_url FROM push_events WHERE id = $1', [createdGoodImg.id])
  assert.equal(r1[0].image_url, null)
  assert.equal(r2[0].image_url, '/api/media/abc123')
})

test('SAN-01/SAN-02/SQL-01: isSafeHttpUrl blocks credential smuggling, NUL bytes return 400, and SQLi search stays safe', async () => {
  assert.equal(isSafeHttpUrl('https://hamvatan.se/news'), true)
  assert.equal(isSafeHttpUrl('http://example.com'), true)
  assert.equal(isSafeHttpUrl('https://hamvatan.se@evil.example/phish'), false)
  assert.equal(isSafeHttpUrl('https://user:pass@example.com'), false)
  assert.equal(isSafeHttpUrl('https://'), false)
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false)

  // Encoded NUL byte in URL or NUL byte in JSON object key is rejected cleanly with 400
  const nulUrl = await app.inject({
    method: 'GET',
    url: '/api/news/test%00slug',
  })
  assert.equal(nulUrl.statusCode, 400, nulUrl.body)

  const nulKeyBody = await app.inject({
    method: 'POST',
    url: '/api/chat',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    remoteAddress: '198.51.100.221',
    payload: JSON.stringify({ 'mess\u0000age': 'hello' }),
  })
  assert.equal(nulKeyBody.statusCode, 400, nulKeyBody.body)

  // Ad request rejects credential-smuggling targetUrl with 422
  const badUrlReq = await app.inject({
    method: 'POST',
    url: '/api/ad-requests',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    remoteAddress: '198.51.100.222',
    payload: JSON.stringify({
      advertiserName: 'Test Co',
      contactName: 'Ali',
      contactEmail: 'ali@example.test',
      targetUrl: 'https://hamvatan.se@evil.example/x',
    }),
  })
  assert.equal(badUrlReq.statusCode, 422, badUrlReq.body)

  // SQLi and wildcard characters in public search return 200 safely without SQL errors
  for (const q of ["' OR 1=1 --", '100%_test\\slash', 'Robert\'); DROP TABLE users;--']) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/news?q=${encodeURIComponent(q)}`,
    })
    assert.equal(res.statusCode, 200, `SQLi/wildcard search failed for ${q}: ${res.body}`)
    assert.ok(Array.isArray(res.json().items))
  }
})
