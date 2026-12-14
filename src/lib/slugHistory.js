import { query } from '../db/pool.js'

/**
 * تاریخچهٔ اسلاگ خبر و کسب‌وکار.
 *
 * slug در پنل قابل ویرایش است، ولی نشانی قدیمی در دنیای بیرون زندگی می‌کند:
 * بک‌لینک، خبرنامه، پست شبکهٔ اجتماعی و نتیجهٔ ایندکس‌شدهٔ گوگل. بدون تاریخچه،
 * هر ویرایش slug یعنی ۴۰۴ برای همهٔ آن‌ها و از دست رفتن دائمی اعتبار.
 *
 * دو عملیات:
 *   - `rememberSlug`: هنگام ویرایش، نشانی قبلی را به همان ردیف وصل می‌کند.
 *   - `movedSlugPath`: هنگام ۴۰۴ در مسیر جزئیات، نشانی فعلی همان محتوا را
 *     برمی‌گرداند تا لایهٔ HTTP بتواند ۳۰۱ بدهد.
 *
 * هر دو فقط با ردیف‌های **منتشرشده** کار می‌کنند: ریدایرکت به صفحه‌ای که وجود
 * ندارد بدتر از ۴۰۴ است. جدول‌ها در migration 030 ساخته شده‌اند و slug در
 * آن‌ها کلید اصلی است (یک نشانی، یک محتوا).
 */

const TARGETS = {
  news: {
    table: 'news_slug_history',
    column: 'news_id',
    view: 'published_news',
    path: '/news',
  },
  business: {
    table: 'company_slug_history',
    column: 'company_id',
    view: 'published_businesses',
    path: '/businesses',
  },
}

function target(kind) {
  const found = TARGETS[kind]
  if (!found) throw new Error(`نوع محتوای ناشناخته برای تاریخچهٔ اسلاگ: ${kind}`)
  return found
}

/**
 * نشانی قبلی را برای ریدایرکت نگه می‌دارد.
 *
 * - اگر slug عوض نشده باشد کاری نمی‌کند.
 * - اگر محتوا به نشانی قبلی خودش برگشته باشد، همان ردیف تاریخچه پاک می‌شود؛
 *   وگرنه نشانی فعلی به خودش ۳۰۱ می‌داد (حلقه).
 * - اگر نشانی قبلی از قبل برای محتوای دیگری ثبت شده بود، بازنویسی نمی‌شود
 *   (`DO NOTHING`): اولین صاحب نشانی برنده است و تاریخچه بی‌صدا جابه‌جا نمی‌شود.
 */
export async function rememberSlug(kind, id, previousSlug, nextSlug) {
  const { table, column } = target(kind)
  const previous = String(previousSlug ?? '').trim()
  const next = String(nextSlug ?? '').trim()
  if (!previous || previous === next) return

  await query(`DELETE FROM ${table} WHERE slug = $1 AND ${column} = $2::bigint`, [next, id])
  await query(
    `INSERT INTO ${table} (slug, ${column}) VALUES ($1, $2::bigint)
     ON CONFLICT (slug) DO NOTHING`,
    [previous, id],
  )
}

/**
 * نشانی فعلیِ محتوایی که این slug قبلاً داشته، یا `null` اگر چنین چیزی نیست.
 * فقط محتوای منتشرشده برمی‌گردد؛ برای خبر آرشیوشده یا کسب‌وکار پیش‌نویس
 * نتیجه `null` است تا ۴۰۴ ساده بماند.
 */
export async function movedSlugPath(kind, slug) {
  const { table, column, view, path } = target(kind)
  const candidate = String(slug ?? '').trim()
  if (!candidate) return null

  const { rows } = await query(
    `SELECT v.slug
       FROM ${table} h
       JOIN ${view} v ON v.id = h.${column}
      WHERE h.slug = $1`,
    [candidate],
  )

  const current = rows[0]?.slug
  if (typeof current !== 'string' || !current || current === candidate) return null
  return `${path}/${encodeURIComponent(current)}`
}
