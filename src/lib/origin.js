import { config } from '../config.js'

const allowedOrigins = new Set(config.allowedOrigins)

/**
 * بررسی مبدأ درخواست (لایه دوم ضد CSRF، کنار SameSite=Lax).
 * درخواست‌های بدون Origin (curl، health check، سرور به سرور) رد نمی‌شوند.
 */
export function isOriginAllowed(origin) {
  if (!origin) return true
  return allowedOrigins.has(String(origin).replace(/\/+$/, ''))
}
