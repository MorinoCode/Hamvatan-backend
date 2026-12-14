import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ADMIN_ONLY_ROUTES,
  STAFF_ROLES,
  canOpenRoute,
  isStaffRole,
  visibleNavItems,
} from '../../adminpanel/src/config/access.ts'

// تصمیم‌های منو و گارد مسیر در پنل، همان تابع‌هایی است که Sidebar و RequireAdmin
// استفاده می‌کنند؛ اینجا بدون مرورگر و بدون دپندنسی جدید آزموده می‌شوند.

const NAV = [
  { to: '/', label: 'داشبورد' },
  { to: '/ad-requests', label: 'درخواست‌ها' },
  { to: '/listings', label: 'آگهی‌های کاربران' },
  { to: '/ads', label: 'تبلیغات' },
  { to: '/advertisers', label: 'آگهی‌دهندگان' },
  { to: '/businesses', label: 'کسب‌وکارها' },
  { to: '/placements', label: 'جایگاه‌ها' },
  { to: '/reports', label: 'گزارش‌ها' },
  { to: '/team', label: 'تیم' },
  { to: '/audit', label: 'تاریخچه' },
]

test('staff roles are exactly admin, moderator and finance', () => {
  assert.deepEqual(STAFF_ROLES, ['admin', 'moderator', 'finance'])
  assert.equal(isStaffRole('admin'), true)
  assert.equal(isStaffRole('moderator'), true)
  assert.equal(isStaffRole('finance'), true)
  assert.equal(isStaffRole('member'), false)
  assert.equal(isStaffRole(null), false)
  assert.equal(isStaffRole(undefined), false)
})

test('a finance user sees dashboard and reports only', () => {
  const items = visibleNavItems(NAV, 'finance')
  assert.deepEqual(items.map((item) => item.to), ['/', '/reports'])
  assert.equal(canOpenRoute('finance', '/reports'), true)
  assert.equal(canOpenRoute('finance', '/reports/detail'), false)
  assert.equal(canOpenRoute('finance', '/ad-requests'), false)
  assert.equal(canOpenRoute('finance', '/ads'), false)
  assert.equal(canOpenRoute('finance', '/team'), false)
})

test('an admin sees and can open everything', () => {
  assert.deepEqual(visibleNavItems(NAV, 'admin'), NAV)
  for (const route of ADMIN_ONLY_ROUTES) assert.equal(canOpenRoute('admin', route), true)
  assert.equal(canOpenRoute('admin', '/ad-requests'), true)
})

test('a moderator sees only dashboard and review queue and cannot reach admin-only routes', () => {
  const items = visibleNavItems(NAV, 'moderator')
  assert.deepEqual(
    items.map((item) => item.to),
    ['/', '/ad-requests', '/listings'],
  )

  for (const route of ADMIN_ONLY_ROUTES) {
    assert.equal(canOpenRoute('moderator', route), false, `مسیر ${route} برای ناظر بسته است`)
    assert.equal(canOpenRoute('moderator', `${route}/123`), false, `زیرمسیر ${route} هم بسته است`)
  }

  assert.equal(canOpenRoute('moderator', '/'), true)
  assert.equal(canOpenRoute('moderator', '/ad-requests?status=pending'), true)
  assert.equal(canOpenRoute('moderator', '/listings'), true)
  assert.equal(canOpenRoute('moderator', '/listings?kind=job'), true)
  assert.equal(canOpenRoute('moderator', '/content-reports'), true)
  // ناظر با allowlist بسته کار می‌کند؛ مسیرهای ناشناخته یا غیرمجاز باز نمی‌شوند.
  assert.equal(canOpenRoute('moderator', '/advertisers-public'), false)
  assert.equal(canOpenRoute('moderator', '/ad-requests-extra'), false)
})

test('a plain user or guest cannot open any panel route', () => {
  for (const role of ['member', null, undefined]) {
    assert.deepEqual(visibleNavItems(NAV, role), [])
    assert.equal(canOpenRoute(role, '/'), false)
    assert.equal(canOpenRoute(role, '/ad-requests'), false)
    assert.equal(canOpenRoute(role, '/team'), false)
  }
})

test('visibleNavItems does not mutate its input', () => {
  const input = NAV.map((item) => ({ ...item }))
  const snapshot = JSON.stringify(input)
  visibleNavItems(input, 'moderator')
  assert.equal(JSON.stringify(input), snapshot)
})
