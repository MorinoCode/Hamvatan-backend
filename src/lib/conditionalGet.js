import { createHash } from 'node:crypto'

// ETag + 304 برای پاسخ‌های خواندنی JSON.
//
// چرا اینجا و نه در پروکسی: پاسخ‌های `no-cache` (مثل تبلیغات) در هر بازدید
// دوباره اعتبارسنجی می‌شوند. بدون ETag، مرورگر بدنه‌ی کامل را می‌گیرد؛ با
// ETag، سرور فقط ۳۰۴ برمی‌گرداند و بدنه از کش مرورگر می‌آید.
//
// قواعد:
// - فقط GET/HEAD و فقط پاسخ ۲۰۰ با بدنه‌ی رشته‌ای/بافری (استریم مبهم است).
// - پاسخ `no-store` و پاسخ شخصی هیچ ETag نمی‌گیرد: نشانه‌ای که کش را تشویق
//   کند نمی‌دهیم. `no-store` گاهی در onSend خودِ مسیر ست می‌شود (بعد از این
//   هوک)؛ برای همین شرط «کاربر شناسایی‌شده» هم جداگانه بررسی می‌شود تا داده‌ی
//   شخصی در هیچ حالتی ETag/۳۰۴ نگیرد. (پاسخ ناشناسِ no-store ممکن است ETag
//   بگیرد؛ ذخیره‌سازی‌اش همچنان با همان no-store ممنوع است.)
// - هش روی بدنه‌ی *فشردنشده* گرفته می‌شود، پس ETag با gzip/br عوض نمی‌شود
//   (`Vary: Accept-Encoding` را خودِ @fastify/compress می‌گذارد).
// - مقایسه‌ی If-None-Match ضعیف است (RFC 9110 §13.1.2): `W/"x"` و `"x"` یکی‌اند.

const CONDITIONAL_METHODS = new Set(['GET', 'HEAD'])
const SENSITIVE_URL_PREFIXES = [
  '/api/auth',
  '/api/admin',
  '/api/my',
  '/api/bookmarks',
  '/api/ad-reports',
  '/api/alerts',
  '/api/ad-requests/status',
  '/api/jobs/status',
  '/api/classifieds/status',
  '/api/push',
  '/api/ingest',
  '/api/health',
  '/api/metrics',
  '/api/app-config',
]

function isSensitiveUrl(rawUrl) {
  const pathOnly = String(rawUrl ?? '').split('?')[0]
  let decoded = pathOnly
  try {
    decoded = decodeURIComponent(pathOnly)
  } catch {
    decoded = pathOnly
  }
  const normalized = decoded.replace(/\/{2,}/g, '/').toLowerCase()
  return SENSITIVE_URL_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  )
}

function cacheControlOf(reply) {
  const value = reply.getHeader?.('cache-control')
  return String(Array.isArray(value) ? value.join(',') : (value ?? '')).toLowerCase()
}

function withoutWeakPrefix(tag) {
  return tag.startsWith('W/') ? tag.slice(2) : tag
}

/** آیا If-None-Match با ETag فعلی منطبق است؟ (`*` یعنی هر نمایش موجود.) */
export function matchesIfNoneMatch(headerValue, etag) {
  if (!headerValue) return false
  const current = withoutWeakPrefix(String(etag))
  return String(headerValue)
    .split(',')
    .map((tag) => tag.trim())
    .some((tag) => tag === '*' || (tag !== '' && withoutWeakPrefix(tag) === current))
}

export function etagFor(payload) {
  return `W/"${createHash('sha1').update(payload).digest('base64url')}"`
}

// هوک مستقیم روی نمونه‌ی ریشه اضافه می‌شود (نه داخل register): هوکِ یک پلاگین
// کپسوله فقط روی مسیرهای همان context اجرا می‌شود و مسیرهای /api که بعداً
// ثبت می‌شوند را نمی‌گیرد.
export function addConditionalGetHook(app) {
  app.addHook('onSend', async (request, reply, payload) => {
    if (!CONDITIONAL_METHODS.has(request.method)) return payload
    if (reply.statusCode !== 200) return payload
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload
    // مسیرها هیچ‌وقت خودشان ETag نمی‌گذارند؛ این هوک تنها نویسندهٔ آن است.
    if (request.authUser) return payload
    if (isSensitiveUrl(request.url)) return payload
    if (cacheControlOf(reply).includes('no-store')) return payload

    const etag = etagFor(payload)
    reply.header('etag', etag)

    if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
      reply.code(304)
      // بدنه ندارد؛ طول یا کدگذاری قبلی نباید در ۳۰۴ بماند.
      reply.removeHeader('content-length')
      reply.removeHeader('content-encoding')
      // برای HEAD، Fastify خودش هندلر onSend مخصوص دارد که با null می‌شکند؛
      // رشته‌ی خالی می‌دهیم و بدنه باز هم ارسال نمی‌شود.
      return request.method === 'HEAD' ? '' : null
    }

    return payload
  })
}
