import { HttpError } from './httpError.js'

/**
 * پاسخ ۴۱۰ برای آگهی منقضی.
 *
 * فقط اطلاعات کوتاه و عمومی آگهی برمی‌گردد (عنوان/دسته/زمان انقضا) تا صفحهٔ
 * دوستانه بتواند پیام دقیق بسازد؛ تماس آگهی‌دهنده هرگز در این پاسخ نمی‌آید.
 * کد `listing_expired` برای کلاینت/ربات ماشین‌خوان است و خود HTTP 410 هم به
 * موتور جست‌وجو می‌گوید صفحه برای همیشه رفته است.
 */
export function expiredListingError(kind, row) {
  return new HttpError(410, 'این آگهی منقضی شده است', {
    code: 'listing_expired',
    details: {
      kind,
      id: String(row.id),
      title: row.title,
      category: row.category_slug ?? '',
      expiredAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    },
  })
}
