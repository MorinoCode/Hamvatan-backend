import { query } from '../db/pool.js'
import { encodeCursor, encodeScoredCursor } from './cursor.js'

// ---------------------------------------------------------------------------
// فهرست‌های عمومی: keyset (cursor) نه offset.
//
// `count(*) OVER()` و OFFSET هر دو با رشد محتوا گران می‌شوند؛ keyset با ایندکس
// (زمان، شناسه) مستقیم به محل شروع صفحه می‌رود. برای دانستن وجود صفحهٔ بعد،
// یک ردیف بیشتر از limit خوانده می‌شود و همان ردیف اضافی به کلاینت نمی‌رود.
// `total` عمداً برنمی‌گردد؛ کلاینت «بعدی» را با cursor می‌گیرد.
// ---------------------------------------------------------------------------

/** جایگزین ISO برای published_at تهی (مرتب‌شده در انتها). */
export const NULL_PUBLISHED_AT = '0001-01-01T00:00:00.000Z'

/** cursor از کلید مرتب‌سازی یک ردیف: (زمان انتشار, id). */
export function publishedAtCursor(row, bucket = null) {
  const at = row.published_at ? new Date(row.published_at).toISOString() : NULL_PUBLISHED_AT
  const parts = bucket === null ? [at, String(row.id)] : [String(bucket), at, String(row.id)]
  return encodeCursor(parts)
}

/** cursor جست‌وجوی مرتب‌شده بر اساس امتیاز: ستون `score` از همان SELECT می‌آید. */
export function scoredCursor(row) {
  const score = Number(row.score ?? 0).toFixed(6)
  const at = row.published_at ? new Date(row.published_at).toISOString() : NULL_PUBLISHED_AT
  return encodeScoredCursor({ score, createdAt: at, id: row.id })
}

/** پاسخ صفحه از ردیف‌های limit+1: ردیف اضافی فقط برای hasMore است. */
export function keysetResponse(rows, { limit, map = (row) => row, cursorOf }) {
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const last = page[page.length - 1]
  return {
    items: page.map(map),
    limit,
    hasMore,
    nextCursor: hasMore && last ? cursorOf(last) : null,
  }
}

/** مقدار زمان برای مقایسه در SQL؛ تهی به -infinity تبدیل می‌شود. */
export function cursorTimestamp(value) {
  return value === NULL_PUBLISHED_AT ? '-infinity' : value
}

// پاسخ فهرست‌های پنل (offset): { items, total, limit, offset }.
// `total` از پنجره‌ی `count(*) OVER()` همان کوئری می‌آید تا شمارنده و ردیف‌ها
// در یک لحظه خوانده شوند و با هم ناهمخوان نشوند؛ اگر صفحه بعد از آخرین ردیف
// خالی باشد، شمارش یک بار جداگانه انجام می‌شود تا total صفرِ نادرست برنگردد.

export async function listResponse(rows, { limit, offset, map = (row) => row, count }) {
  const total = rows.length
    ? Number(rows[0].total_count)
    : offset > 0 && count
      ? await count()
      : 0
  return { items: rows.map(map), total, limit, offset }
}

/** شمارش کل برای صفحه‌های خالی؛ فقط وقتی لازم است صدا زده می‌شود. */
export function countTotal({ from, where = '', params = [] }) {
  return async () => {
    const { rows } = await query(`SELECT count(*)::int AS total FROM ${from} ${where}`, params)
    return Number(rows[0].total)
  }
}

/** عبارت SELECT مشترک: ستون‌های فهرست + شمارش کل در همان رفت‌وبرگشت. */
export const TOTAL_COLUMN = 'count(*) OVER() AS total_count'
