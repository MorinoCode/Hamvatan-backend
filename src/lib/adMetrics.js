/**
 * نرخ کلیک برای پنل. با صفر نمایش تقسیم بر صفر نمی‌کنیم و مقدار صفر
 * برمی‌گردانیم (نه NaN) تا نمودار و CSV عدد معتبر بگیرند.
 */
export function ctrPercent(impressions, clicks) {
  return impressions > 0 ? clicks / impressions : 0
}
