import { config } from '../config.js'
import { query } from '../db/pool.js'

/**
 * آگهی‌های فعالی که expires_at آن‌ها گذشته را expired می‌کند تا وضعیت دیتابیس
 * با ویوهای عمومی و شمارنده‌های داشبورد یکی باشد. تابع SQL idempotent است.
 */
export async function runExpirySweep({ logger = console } = {}) {
  const { rows } = await query('SELECT * FROM expire_stale_listings()')
  // تابع SQL همیشه یک ردیف برمی‌گرداند؛ ستون‌ها همیشه عددی‌اند.
  const row = rows[0]
  const result = {
    expiredJobs: Number(row.expired_jobs),
    expiredClassifieds: Number(row.expired_classifieds),
  }

  // فقط شمارش؛ هیچ داده‌ای از آگهی لاگ نمی‌شود.
  logger.info?.(result, 'expire_stale_listings sweep finished')
  return result
}

/**
 * حذف ردیف‌های قدیمی تاریخچه تغییرات تا جدول بی‌کران رشد نکند.
 * بازه کمتر از یک روز توسط تابع SQL رد می‌شود.
 */
export async function runAuditRetention({
  retainDays = config.maintenance.auditRetentionDays,
  logger = console,
} = {}) {
  const requested = Number(retainDays)
  if (!Number.isFinite(requested) || requested < 1) {
    throw new RangeError('بازه نگهداشت تاریخچه باید حداقل یک روز باشد')
  }
  const days = Math.trunc(requested)
  const { rows } = await query('SELECT purge_admin_audit_log($1::interval) AS removed', [`${days} days`])
  const result = { removed: Number(rows[0].removed), retainDays: days }

  logger.info?.(result, 'admin audit retention finished')
  return result
}
