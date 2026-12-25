import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { decryptBuffer, encryptBuffer } from '../src/lib/backup.js'
import { CSRF_COOKIE, CSRF_HEADER, createCsrfToken, isBoundCsrfToken } from '../src/lib/csrf.js'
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
