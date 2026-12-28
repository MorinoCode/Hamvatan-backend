import { createHmac } from 'node:crypto'

export function envBool(value, fallback = false) {
  if (value === undefined || value === '') return fallback
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase())
}

export function envInt(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

export function envList(value) {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, ''))
    .filter(Boolean)
}

export function parseRateLimitDriver(value) {
  const driver = String(value ?? '')
    .trim()
    .toLowerCase()
  if (!driver) return 'memory'
  if (driver === 'memory' || driver === 'postgres') return driver
  throw new Error('RATE_LIMIT_STORE باید «memory» یا «postgres» باشد.')
}

export function deriveAppSecret(explicitSecret, purpose, fallbacks) {
  const explicit = explicitSecret?.trim()
  if (explicit) return explicit
  const seed = fallbacks.find((item) => typeof item === 'string' && item.trim())?.trim() ?? ''
  return createHmac('sha256', purpose).update(seed).digest('hex')
}

export function validatePort(port, rawPort) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `PORT=${rawPort} معتبر نیست: پورت باید عددی بین ۱ و ۶۵۵۳۵ باشد. ` +
        'مقدار ۰ یعنی انتخاب پورت تصادفی و مبدأ/نشست پنل را می‌شکند؛ PORT را تنظیم کنید یا unset کنید.',
    )
  }
}

export function buildAllowedOrigins({ isProduction, port, appOrigin, adminOrigin, capacitorOrigins, extraOrigins }) {
  const loopbackOrigins = isProduction
    ? []
    : [
        `http://localhost:${port}`,
        `http://127.0.0.1:${port}`,
        'http://localhost:5180',
        'http://127.0.0.1:5180',
        'http://localhost:5173',
        'http://127.0.0.1:5173',
        'http://127.0.0.1:5174',
      ]

  return [
    ...new Set([
      appOrigin,
      adminOrigin,
      ...loopbackOrigins,
      ...envList(capacitorOrigins),
      ...envList(extraOrigins),
    ]),
  ]
}
