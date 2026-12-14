import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'

// ظرفیت را قبل از import ماژول‌های برنامه تنظیم می‌کنیم؛ config یک بار خوانده
// می‌شود و هر فایل تست در پروسه جدا اجرا می‌شود (test isolation پیش‌فرض Node).
process.env.TEAM_ASSIGNMENT_CAPACITY = '2'

const { buildApp } = await import('../src/app.js')
const { closePool, query } = await import('../src/db/pool.js')
const { pickLeastLoadedAssignee, toAssignee } = await import('../src/lib/assignment.js')

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const password = 'AssignTeam123!'
const adminEmail = `assign-admin-${runId}@example.test`
const moderatorEmail = `assign-mod-${runId}@example.test`
const moderator2Email = `assign-mod2-${runId}@example.test`

let app
let adminCookie
let moderatorCookie
let moderator2Cookie
let adminId
let moderatorId
let moderator2Id
const requestIds = []

async function submit(title) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/ad-requests',
    headers: { origin: ORIGIN },
    payload: {
      advertiserName: `Assign ${runId}`,
      contactName: 'آزمون واگذاری',
      contactEmail: `assign-${runId}-${requestIds.length + 1}@example.test`,
      placementCode: 'article-bottom',
      type: 'text-link',
      title,
      targetUrl: `https://example.test/assign/${requestIds.length + 1}`,
    },
  })
  assert.equal(response.statusCode, 201, response.body)
  const body = response.json()
  requestIds.push(body.id)
  return body
}

async function assigneesWith(cookie) {
  const response = await app.inject({
    method: 'GET',
    url: '/api/admin/ad-requests/assignees',
    cookies: { tillsamans_sid: cookie },
  })
  assert.equal(response.statusCode, 200, response.body)
  return response.json()
}

async function patchMeta(id, payload, cookie = adminCookie) {
  return app.inject({
    method: 'PATCH',
    url: `/api/admin/ad-requests/${id}/meta`,
    headers: { origin: ORIGIN },
    cookies: { tillsamans_sid: cookie },
    payload,
  })
}

before(async () => {
  app = await buildApp({ logger: false })

  // signup فقط برای اعضای تیم؛ نقش‌ها همان لحظه در دیتابیس تنظیم می‌شوند.
  const moderatorSignup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { displayName: 'ناظر واگذاری', email: moderatorEmail, password },
  })
  assert.equal(moderatorSignup.statusCode, 201, moderatorSignup.body)
  moderatorCookie = moderatorSignup.cookies.find((cookie) => cookie.name === 'tillsamans_sid')?.value
  moderatorId = moderatorSignup.json().user.id

  const moderator2Signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { displayName: 'ناظر دوم', email: moderator2Email, password },
  })
  assert.equal(moderator2Signup.statusCode, 201, moderator2Signup.body)
  moderator2Cookie = moderator2Signup.cookies.find((cookie) => cookie.name === 'tillsamans_sid')?.value
  moderator2Id = moderator2Signup.json().user.id

  const adminSignup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { displayName: 'مدیر واگذاری', email: adminEmail, password },
  })
  assert.equal(adminSignup.statusCode, 201, adminSignup.body)
  adminCookie = adminSignup.cookies.find((cookie) => cookie.name === 'tillsamans_sid')?.value
  adminId = adminSignup.json().user.id

  await query("UPDATE users SET role = 'admin' WHERE email = $1", [adminEmail])
  await query("UPDATE users SET role = 'moderator' WHERE email = ANY($1::text[])", [
    [moderatorEmail, moderator2Email],
  ])

  for (let index = 1; index <= 6; index += 1) {
    await submit(`درخواست واگذاری ${runId} — ${index}`)
  }
})

after(async () => {
  if (requestIds.length) {
    // audit حذف نمی‌شود تا زنجیره‌ی hash سالم بماند (retention پاکش می‌کند).
    await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [requestIds])
  }
  await query('DELETE FROM users WHERE email = ANY($1::text[])', [
    [adminEmail, moderatorEmail, moderator2Email],
  ])
  await app.close()
  await closePool()
})

test('least-loaded selection skips full members and breaks ties deterministically', () => {
  const rows = [
    { id: '9', open_assigned: 2 },
    { id: '3', open_assigned: 1 },
    { id: '2', open_assigned: 1 },
    { id: '4', open_assigned: 0 },
  ]

  assert.equal(pickLeastLoadedAssignee(rows, 2).id, '4')
  assert.equal(pickLeastLoadedAssignee([{ id: '1', open_assigned: 2 }], 2), null)
  assert.equal(pickLeastLoadedAssignee([{ id: '2', open_assigned: 1 }, { id: '1', open_assigned: 1 }], 2).id, '1')

  assert.deepEqual(toAssignee({ id: 7, email: 'a@example.test', display_name: 'الف', role: 'admin', open_assigned: 2 }, 2), {
    id: '7',
    email: 'a@example.test',
    displayName: 'الف',
    role: 'admin',
    openAssigned: 2,
    capacity: 2,
    atCapacity: true,
    remaining: 0,
  })
})

test('moderators can read team workload with capacity, while account management stays admin-only', async () => {
  const workload = await assigneesWith(moderatorCookie)
  assert.equal(workload.capacity, 2)
  const mine = workload.items.find((item) => item.id === moderatorId)
  assert.ok(mine, 'ناظر خودش را در فهرست واگذاری می‌بیند')
  assert.equal(mine.openAssigned, 0)
  assert.equal(mine.atCapacity, false)

  const team = await app.inject({
    method: 'GET',
    url: '/api/admin/team',
    cookies: { tillsamans_sid: adminCookie },
  })
  assert.equal(team.statusCode, 200)
  const adminRow = team.json().items.find((item) => item.id === adminId)
  assert.equal(adminRow.assignmentCapacity, 2)
  assert.equal(adminRow.openAssigned, 0)

  const forbidden = await app.inject({
    method: 'GET',
    url: '/api/admin/team',
    cookies: { tillsamans_sid: moderatorCookie },
  })
  assert.equal(forbidden.statusCode, 403)
})

test('fair assignment picks the least-loaded active member and bumps the version atomically', async () => {
  // یک کار باز روی مدیر می‌گذاریم تا ناظرها کم‌بارتر باشند.
  await query('UPDATE ad_requests SET assigned_to = $1 WHERE id = $2', [adminId, requestIds[0]])

  const before = await assigneesWith(adminCookie)
  const capacity = before.capacity
  const eligible = before.items.filter((item) => item.openAssigned < capacity)
  const minimum = Math.min(...eligible.map((item) => item.openAssigned))
  const expected = eligible
    .filter((item) => item.openAssigned === minimum)
    .sort((a, b) => Number(a.id) - Number(b.id))[0]
  assert.ok(expected, 'حداقل یک عضو با ظرفیت باقی‌مانده هست')

  const fair = await app.inject({
    method: 'POST',
    url: `/api/admin/ad-requests/${requestIds[1]}/assign-fair`,
    headers: { origin: ORIGIN },
    cookies: { tillsamans_sid: moderatorCookie },
    payload: { version: 1 },
  })
  assert.equal(fair.statusCode, 200, fair.body)
  assert.equal(fair.json().assignedTo, expected.id)
  assert.ok(fair.json().assignedToName, 'نام مسئول در پاسخ هست')

  const after = await assigneesWith(adminCookie)
  const chosen = after.items.find((item) => item.id === expected.id)
  assert.equal(chosen.openAssigned, expected.openAssigned + 1)

  // همان نسخه قدیمی دیگر معتبر نیست (پاسخ تازه version=2 دارد).
  const stale = await app.inject({
    method: 'POST',
    url: `/api/admin/ad-requests/${requestIds[1]}/assign-fair`,
    headers: { origin: ORIGIN },
    cookies: { tillsamans_sid: moderatorCookie },
    payload: { version: 1 },
  })
  assert.equal(stale.statusCode, 409)
  assert.equal(stale.json().code, 'stale_version')
})

test('manual assignment refuses a full member but still allows note edits on their own item', async () => {
  // دو کار باز روی ناظر اول؛ ظرفیت این تست ۲ است.
  await query('UPDATE ad_requests SET assigned_to = $1 WHERE id = ANY($2::bigint[])', [
    moderatorId,
    [requestIds[2], requestIds[3]],
  ])

  const blocked = await patchMeta(requestIds[4], {
    assignedTo: moderatorId,
    internalNote: 'باید رد شود',
    version: 1,
  })
  assert.equal(blocked.statusCode, 409, blocked.body)
  assert.equal(blocked.json().code, 'assignee_at_capacity')

  // جابه‌جایی به عضو خالی مجاز است.
  const moved = await patchMeta(requestIds[4], {
    assignedTo: moderator2Id,
    internalNote: 'به ناظر دوم',
    version: 1,
  })
  assert.equal(moved.statusCode, 200, moved.body)
  assert.equal(moved.json().assignedTo, moderator2Id)

  // ویرایش یادداشت روی همان مسئولِ پُر، بار جدید نمی‌سازد و نباید مسدود شود.
  const sameOwner = await patchMeta(requestIds[2], {
    assignedTo: moderatorId,
    internalNote: 'یادداشت تازه',
    version: 1,
  })
  assert.equal(sameOwner.statusCode, 200, sameOwner.body)
  assert.equal(sameOwner.json().internalNote, 'یادداشت تازه')
})
