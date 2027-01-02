import { HttpError } from './httpError.js'

// سیاست دسترسی پنل: admin همه‌کاره است؛ moderator فقط دامنه‌ی بازبینی صف.
// allowlist صریح است و هر مسیر تازه به‌طور پیش‌فرض فقط برای admin باز می‌شود.
// نقش finance فقط داده تجاری/گزارش را می‌بیند؛ به صف بازبینی و تنظیمات دسترسی ندارد.
const FINANCE_ALLOWED = new Set([
  'GET /stats',
  'GET /reports/ads',
  'GET /reports/ads/export.csv',
  'GET /placements',
  'GET /placements/capacity',
  'GET /placements/calendar',
  'GET /advertisers',
  'GET /campaigns',
  'GET /campaigns/expiring',
])

const MODERATOR_ALLOWED = new Set([
  'GET /stats',
  'GET /ads',
  'GET /placements',
  'GET /ad-requests',
  'GET /ad-requests/assignees',
  // نوار ظرفیت و پیش‌بررسی تداخل، فقط‌خواندنی و بخشی از همان تصمیم تأیید هستند.
  'GET /ad-requests/capacity',
  'GET /ad-requests/:id/conflicts',
  'PATCH /ad-requests/:id/content',
  'PATCH /ad-requests/:id/meta',
  'POST /ad-requests/:id/assign-fair',
  'POST /ad-requests/:id/approve',
  'POST /ad-requests/:id/reject',
  'POST /ad-requests/:id/needs-info',
  'POST /ad-requests/bulk',
  // صف آگهی‌های کاربر (متفرقه/کاری): بازبینی هم داخل دامنه ناظر است.
  'GET /listings',
  'POST /listings/:kind/:id/approve',
  'POST /listings/:kind/:id/reject',
  // صف گزارش تخلف: رسیدگی (برداشتن محتوا یا رد گزارش) هم در دامنه ناظر است.
  'GET /content-reports',
  'GET /content-reports/:id',
  'POST /content-reports/:id/resolve',
])

/** مسیر را از پیشوندهای /api و /admin جدا می‌کند تا الگو مستقل از prefix بماند. */
export function normalizeAdminRoute(url) {
  return String(url ?? '')
    .replace(/^\/api(?=\/)/, '')
    .replace(/^\/admin(?=\/|$)/, '')
}

/**
 * @param {{ role?: string|null, method?: string, url?: string }} input
 * url همان الگوی مسیر Fastify است (مثل `/ad-requests/:id/approve`).
 */
export function canAccessAdminRoute({ role, method, url }) {
  if (role === 'admin') return true
  const key = `${String(method ?? 'GET').toUpperCase()} ${normalizeAdminRoute(url)}`
  if (role === 'finance') return FINANCE_ALLOWED.has(key)
  if (role !== 'moderator') return false
  return MODERATOR_ALLOWED.has(key)
}

/** گارد preHandler برای /api/admin؛ بعد از requireRole اجرا می‌شود. */
export function assertAdminScope(request) {
  const url = request.routeOptions?.url ?? request.url
  if (!canAccessAdminRoute({ role: request.authUser?.role, method: request.method, url })) {
    throw new HttpError(403, 'این حساب اجازه این عملیات را ندارد', { code: 'forbidden' })
  }
}
