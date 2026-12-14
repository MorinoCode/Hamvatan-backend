import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { canAccessAdminRoute, normalizeAdminRoute } from '../src/lib/adminPolicy.js'

// سیاست دسترسی: member هیچ‌جا، moderator فقط دامنه بازبینی صف، admin همه‌جا.
// تست انتها‌به‌انتها با نقش واقعی کاربر روی API زنده اجرا می‌شود.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const password = 'ModeratorPass123!'
const moderatorEmail = `moderator-${runId}@example.test`
const memberEmail = `member-${runId}@example.test`
const advertiserEmail = `advertiser-${runId}@example.test`

let app
let moderatorCookie
let memberCookie
let moderatorId
let requestId

async function signup(email, displayName) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { displayName, email, password },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.cookies.find((cookie) => cookie.name === 'tillsamans_sid')?.value
}

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  if (requestId) {
    // audit عمداً حذف نمی‌شود: زنجیره‌ی hash فقط با append سالم می‌ماند و
    // ردیف‌های tests با retention پاک می‌شوند.
    await query('DELETE FROM ad_requests WHERE id = $1', [requestId])
  }
  await query('DELETE FROM users WHERE email = ANY($1::text[])', [[moderatorEmail, memberEmail]])
  await app.close()
  await closePool()
})

test('policy allowlist is explicit and deny-by-default', () => {
  assert.equal(normalizeAdminRoute('/admin/ad-requests'), '/ad-requests')
  assert.equal(normalizeAdminRoute('/api/admin/ad-requests'), '/ad-requests')
  assert.equal(normalizeAdminRoute('/ad-requests'), '/ad-requests')
  assert.equal(normalizeAdminRoute('/administrator'), '/administrator')

  assert.equal(canAccessAdminRoute({ role: 'admin', method: 'DELETE', url: '/admin/team/1' }), true)
  assert.equal(canAccessAdminRoute({ role: 'moderator', method: 'GET', url: '/admin/ad-requests' }), true)
  assert.equal(canAccessAdminRoute({ role: 'moderator', method: 'GET', url: '/admin/ad-requests/assignees' }), true)
  assert.equal(
    canAccessAdminRoute({ role: 'moderator', method: 'POST', url: '/admin/ad-requests/:id/assign-fair' }),
    true,
  )
  assert.equal(canAccessAdminRoute({ role: 'moderator', method: 'POST', url: '/admin/ad-requests/:id/approve' }), true)
  assert.equal(canAccessAdminRoute({ role: 'moderator', method: 'GET', url: '/admin/ad-requests/capacity' }), true)
  assert.equal(
    canAccessAdminRoute({ role: 'moderator', method: 'GET', url: '/admin/ad-requests/:id/conflicts' }),
    true,
  )
  assert.equal(canAccessAdminRoute({ role: 'finance', method: 'GET', url: '/admin/ad-requests/capacity' }), false)
  assert.equal(
    canAccessAdminRoute({ role: 'finance', method: 'POST', url: '/admin/campaigns/:id/report-link' }),
    false,
  )
  assert.equal(canAccessAdminRoute({ role: 'moderator', method: 'PATCH', url: '/admin/placements/:code' }), false)
  assert.equal(canAccessAdminRoute({ role: 'moderator', method: 'GET', url: '/admin/team' }), false)
  assert.equal(canAccessAdminRoute({ role: 'moderator', method: 'DELETE', url: '/admin/ads/:id' }), false)
  assert.equal(canAccessAdminRoute({ role: 'member', method: 'GET', url: '/admin/ad-requests' }), false)
})

test('a moderator can work the review queue but not administer the panel', async () => {
  moderatorCookie = await signup(moderatorEmail, 'ناظر آزمون')
  memberCookie = await signup(memberEmail, 'عضو آزمون')
  await query("UPDATE users SET role = 'moderator' WHERE email = $1", [moderatorEmail])

  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    cookies: { tillsamans_sid: moderatorCookie },
  })
  assert.equal(me.json().user.role, 'moderator', 'نقش ناظر از دیتابیس خوانده می‌شود')
  moderatorId = me.json().user.id

  // یک درخواست عمومی تازه برای کار روی صف.
  const submit = await app.inject({
    method: 'POST',
    url: '/api/ad-requests',
    headers: { origin: ORIGIN },
    payload: {
      advertiserName: `Access ${runId}`,
      contactName: 'آزمون دسترسی',
      contactEmail: advertiserEmail,
      placementCode: 'article-bottom',
      type: 'text-link',
      title: `Access request ${runId}`,
      targetUrl: `https://example.test/${runId}`,
    },
  })
  assert.equal(submit.statusCode, 201, submit.body)
  requestId = submit.json().id

  const queue = await app.inject({
    method: 'GET',
    url: '/api/admin/ad-requests',
    cookies: { tillsamans_sid: moderatorCookie },
  })
  assert.equal(queue.statusCode, 200)
  assert.ok(queue.json().items.some((item) => item.id === requestId))

  // اقدام روی صف مجاز است و با actor خودِ ناظر ثبت می‌شود.
  const assign = await app.inject({
    method: 'PATCH',
    url: `/api/admin/ad-requests/${requestId}/meta`,
    headers: { origin: ORIGIN },
    cookies: { tillsamans_sid: moderatorCookie },
    payload: { assignedTo: moderatorId, internalNote: 'در حال بررسی', version: 1 },
  })
  assert.equal(assign.statusCode, 200, assign.body)
  assert.equal(assign.json().assignedTo, moderatorId)

  const audit = await query(
    "SELECT actor_user_id FROM admin_audit_log WHERE entity_id = $1 AND action = 'request.meta_update'",
    [String(requestId)],
  )
  assert.equal(String(audit.rows[0]?.actor_user_id), String(moderatorId))

  // مسیرهای خارج از دامنه بازبینی برای ناظر ۴۰۳ می‌دهند (نه ۵۰۰).
  for (const [method, url, payload] of [
    ['GET', '/api/admin/team', undefined],
    ['GET', '/api/admin/audit', undefined],
    ['PATCH', '/api/admin/placements/home-hero', { maxItems: 1 }],
    ['DELETE', `/api/admin/ads/${requestId}`, undefined],
  ]) {
    const response = await app.inject({
      method,
      url,
      headers: { origin: ORIGIN },
      cookies: { tillsamans_sid: moderatorCookie },
      ...(payload ? { payload } : {}),
    })
    assert.equal(response.statusCode, 403, `${method} ${url}`)
    assert.equal(response.json().code, 'forbidden')
  }

  // کاربر member همچنان هیچ دسترسی‌ای ندارد.
  const memberStats = await app.inject({
    method: 'GET',
    url: '/api/admin/stats',
    cookies: { tillsamans_sid: memberCookie },
  })
  assert.equal(memberStats.statusCode, 403)
})
