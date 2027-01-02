// پاک‌سازی رازها از متن/لاگ و نگهبان تنظیمات تولید.
// این ماژول هیچ import داخلی ندارد تا config.js بتواند بدون چرخه آن را بخواند.

const DATABASE_URL_PATTERN = /(postgres(?:ql)?:\/\/[^:\s/@]*:)([^@\s]+)(@)/gi
const BEARER_PATTERN = /(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi
const METRICS_HEADER_PATTERN = /(\bx-metrics-token["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]+/gi
const QUERY_SECRET_PATTERN =
  /([?&](?:[a-z0-9_.-]*(?:token|key|secret|password|sig(?:nature)?)|code)=)[^&\s#]+/gi
const STATUS_TOKEN_PATTERN =
  /(\/status\/(?:(?:job|classified)\/)?|\/ad-reports\/|\/alerts\/|\/verify-email\/|\/reset-password\/)[^/?#\s]+/gi

/** `postgres://user:pass@host/db` → `postgres://user:[redacted]@host/db` */
export function redactDatabaseUrl(value) {
  return String(value ?? '').replace(DATABASE_URL_PATTERN, '$1[redacted]$3')
}

/**
 * متن آزاد (خطا، stack، پیام لاگ) را برای ذخیره/نمایش امن می‌کند.
 * کوکی/هدر و بدنه در redact خود pino جدا پوشش داده می‌شوند؛ اینجا فقط
 * رشته‌هایی که ممکن است داخل پیام یا URL بیایند.
 */
export function redactSecrets(value) {
  return redactDatabaseUrl(value)
    .replace(BEARER_PATTERN, '$1[redacted]')
    .replace(METRICS_HEADER_PATTERN, '$1[redacted]')
    .replace(QUERY_SECRET_PATTERN, '$1[redacted]')
    .replace(STATUS_TOKEN_PATTERN, '$1[token]')
}

/** URL درخواست برای لاگ: توکن پیگیری/کوئری‌های حساس و اعتبار DB ماسک می‌شوند. */
export function maskRequestUrl(value) {
  return redactSecrets(value)
}

const DEFAULT_DB_PASSWORDS = new Set(['postgres', 'password', 'changeme', 'tills', 'admin'])

/**
 * اشکال‌های تنظیمات امنیتی تولید را برمی‌گرداند (خالی = سالم).
 * عمداً به‌جای حدس‌زدن، فقط موارد قطعی را رد می‌کند: رمز پیش‌فرض DB، مبدأ
 * غیر HTTPS و کوکی ناامن. رمز خالی/peer auth مجاز است چون استقرار محلی معتبری دارد.
 */
export function productionConfigProblems({
  isProduction,
  databaseUrl,
  appOrigin,
  adminOrigin,
  cookieSecure,
}) {
  if (!isProduction) return []

  const problems = []
  let parsed
  try {
    parsed = new URL(databaseUrl)
  } catch {
    return ['DATABASE_URL یک URL معتبر نیست']
  }

  const password = decodeURIComponent(parsed.password)
  const username = decodeURIComponent(parsed.username)
  if (password && (DEFAULT_DB_PASSWORDS.has(password.toLowerCase()) || password === username)) {
    problems.push('رمز DATABASE_URL پیش‌فرض/ضعیف است؛ رمز تولید واقعی بدهید')
  }

  for (const [name, origin] of [
    ['APP_ORIGIN', appOrigin],
    ['ADMIN_ORIGIN', adminOrigin],
  ]) {
    if (!/^https:\/\//i.test(String(origin ?? ''))) {
      problems.push(`${name} در تولید باید با https:// شروع شود`)
    }
  }

  if (!cookieSecure) {
    problems.push('COOKIE_SECURE در تولید باید true باشد (نشست روی HTTPS)')
  }

  return problems
}

/** در تولید، استارتاپ را با پیام واضح متوقف می‌کند. */
export function assertProductionSecrets(options) {
  const problems = productionConfigProblems(options)
  if (problems.length) {
    throw new Error(`تنظیمات امنیتی تولید ناقص است:\n - ${problems.join('\n - ')}`)
  }
}
