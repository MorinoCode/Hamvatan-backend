import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { totpFor } from '../src/lib/twoFactor.js'

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const PASSWORD = 'StoreCompliancePass123!'

let app
const createdUserEmails = []
let createdCompanyIds = []

async function signupUser(prefix, role = 'member') {
  const email = `store-${prefix}-${runId}@example.test`
  createdUserEmails.push(email)
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '198.51.100.211',
    payload: { displayName: `Store ${prefix}`, email, password: PASSWORD },
  })
  assert.equal(res.statusCode, 201, res.body)
  await query('UPDATE users SET role = $1, email_verified_at = now() WHERE email = $2', [role, email])
  const raw = res.headers['set-cookie']
  const cookie = (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
  const { rows } = await query('SELECT id FROM users WHERE email = $1', [email])
  return { id: String(rows[0].id), email, cookie }
}

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  if (createdCompanyIds.length) {
    await query(
      `DELETE FROM content_reports WHERE target_type = 'business' AND target_id = ANY($1::bigint[])`,
      [createdCompanyIds],
    )
    await query('DELETE FROM companies WHERE id = ANY($1::bigint[])', [createdCompanyIds])
  }
  if (createdUserEmails.length) {
    await query('DELETE FROM users WHERE email = ANY($1::text[])', [createdUserEmails])
  }
  await app.close()
  await closePool()
})

test('DELETE /api/auth/account permanently deletes user, sessions, and push subscriptions', async () => {
  const user = await signupUser('member-del', 'member')

  // Attach a push subscription to verify cleanup on deletion
  const sub = await app.inject({
    method: 'POST',
    url: '/api/push/subscribe',
    headers: { origin: ORIGIN, cookie: user.cookie },
    remoteAddress: '198.51.100.212',
    payload: {
      platform: 'ios',
      deviceToken: `del-acct-token-${runId}-1234567890`,
      preferences: [{ channel: 'news' }],
    },
  })
  assert.equal(sub.statusCode, 200, sub.body)
  const subId = sub.json().subscriptionId

  // Wrong password rejected with 401
  const badPass = await app.inject({
    method: 'DELETE',
    url: '/api/auth/account',
    headers: { origin: ORIGIN, cookie: user.cookie },
    remoteAddress: '198.51.100.212',
    payload: { password: 'WrongPassword123!' },
  })
  assert.equal(badPass.statusCode, 401, badPass.body)

  // Valid password permanently deletes account
  const okDel = await app.inject({
    method: 'DELETE',
    url: '/api/auth/account',
    headers: { origin: ORIGIN, cookie: user.cookie },
    remoteAddress: '198.51.100.212',
    payload: { password: PASSWORD },
  })
  assert.equal(okDel.statusCode, 200, okDel.body)
  assert.equal(okDel.json().ok, true)

  const { rows: userRows } = await query('SELECT id FROM users WHERE id = $1', [user.id])
  assert.equal(userRows.length, 0)

  const { rows: subRows } = await query('SELECT id FROM push_subscriptions WHERE id = $1', [subId])
  assert.equal(subRows.length, 0)

  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: user.cookie },
  })
  assert.equal(me.json().user, null)
})

test('DELETE /api/auth/account requires 2FA code when 2FA is enabled', async () => {
  const user = await signupUser('mfa-del', 'member')

  const setup = await app.inject({
    method: 'POST',
    url: '/api/auth/2fa/setup',
    headers: { origin: ORIGIN, cookie: user.cookie },
    remoteAddress: '198.51.100.213',
  })
  assert.equal(setup.statusCode, 200, setup.body)
  const { secret } = setup.json()
  const nowMs = Date.now()
  const enable = await app.inject({
    method: 'POST',
    url: '/api/auth/2fa/enable',
    headers: { origin: ORIGIN, cookie: user.cookie },
    remoteAddress: '198.51.100.213',
    payload: { code: totpFor(secret, user.email).generate({ timestamp: nowMs - 30_000 }) },
  })
  assert.equal(enable.statusCode, 200, enable.body)
  const rawNew = enable.headers['set-cookie']
  const rotatedCookie = (Array.isArray(rawNew) ? rawNew[0] : rawNew).split(';')[0]

  // Missing code -> 422 two_factor_required
  const missingCode = await app.inject({
    method: 'DELETE',
    url: '/api/auth/account',
    headers: { origin: ORIGIN, cookie: rotatedCookie },
    remoteAddress: '198.51.100.213',
    payload: { password: PASSWORD },
  })
  assert.equal(missingCode.statusCode, 422, missingCode.body)
  assert.equal(missingCode.json().code, 'two_factor_required')

  // Valid TOTP code -> 200 deleted
  const okDel = await app.inject({
    method: 'DELETE',
    url: '/api/auth/account',
    headers: { origin: ORIGIN, cookie: rotatedCookie },
    remoteAddress: '198.51.100.213',
    payload: {
      password: PASSWORD,
      code: totpFor(secret, user.email).generate({ timestamp: nowMs }),
    },
  })
  assert.equal(okDel.statusCode, 200, okDel.body)
})

test('POST /api/reports supports business targets and admin removal unpublishes the business', async () => {
  const admin = await signupUser('biz-admin', 'admin')
  await query(
    `UPDATE user_sessions SET step_up_until = now() + interval '10 minutes' WHERE user_id = $1`,
    [admin.id],
  )

  const { rows: draftRows } = await query(
    `INSERT INTO companies (name, slug, is_published)
     VALUES ($1, $2, false)
     RETURNING id`,
    [`Draft Biz ${runId}`, `draft-biz-${runId}`],
  )
  const draftId = String(draftRows[0].id)
  createdCompanyIds.push(draftId)

  const { rows: pubRows } = await query(
    `INSERT INTO companies (name, slug, is_published, published_at)
     VALUES ($1, $2, true, now() - interval '1 hour')
     RETURNING id`,
    [`Published Biz ${runId}`, `pub-biz-${runId}`],
  )
  const pubId = String(pubRows[0].id)
  createdCompanyIds.push(pubId)

  // Unpublished business cannot be reported (anti-enumeration 404)
  const draftReport = await app.inject({
    method: 'POST',
    url: '/api/reports',
    remoteAddress: '198.51.100.214',
    payload: { targetType: 'business', targetId: draftId, reason: 'spam' },
  })
  assert.equal(draftReport.statusCode, 404, draftReport.body)

  // Published business can be reported
  const pubReport = await app.inject({
    method: 'POST',
    url: '/api/reports',
    remoteAddress: '198.51.100.215',
    payload: { targetType: 'business', targetId: pubId, reason: 'scam', details: 'اطلاعات جعلی' },
  })
  assert.equal(pubReport.statusCode, 201, pubReport.body)

  // Admin filters reports by targetType=business and removes it
  const listRes = await app.inject({
    method: 'GET',
    url: '/api/admin/content-reports?targetType=business&status=open',
    headers: { cookie: admin.cookie },
  })
  assert.equal(listRes.statusCode, 200, listRes.body)
  const report = listRes.json().items.find((item) => String(item.targetId) === pubId)
  assert.ok(report, 'business report should appear in admin queue')

  const resolveRes = await app.inject({
    method: 'POST',
    url: `/api/admin/content-reports/${report.id}/resolve`,
    headers: { origin: ORIGIN, cookie: admin.cookie, 'content-type': 'application/json' },
    payload: JSON.stringify({ action: 'remove', note: 'کسب‌وکار پس از بررسی لغو انتشار شد' }),
  })
  assert.equal(resolveRes.statusCode, 200, resolveRes.body)

  const { rows: afterRows } = await query('SELECT is_published FROM companies WHERE id = $1', [pubId])
  assert.equal(afterRows[0].is_published, false)
})
