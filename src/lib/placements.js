// سازگاری قالب/جایگاه — تنها منبع سرور، ستون `ad_placements.allowed_types` است.
// سایت و پنل همان قاعده را برای انتخاب/هشدار آینه می‌کنند؛ scripts/check-placements.mjs
// هم‌خوانی هر سه را بررسی می‌کند.

const SLUG_TO_DB = {
  banner: 'banner',
  'sponsored-card': 'sponsored_card',
  'text-link': 'text_link',
}

const DB_TO_SLUG = {
  banner: 'banner',
  sponsored_card: 'sponsored-card',
  text_link: 'text-link',
}

export const CREATIVE_TYPE_LABELS = {
  banner: 'بنر تصویری',
  'sponsored-card': 'کارت هم‌شکل محتوا',
  'text-link': 'لینک متنی',
}

/** enum دیتابیس (`sponsored_card`) → اسلاگ API (`sponsored-card`). */
export function creativeTypeSlug(value) {
  return DB_TO_SLUG[value] ?? value
}

/** اسلاگ API (`sponsored-card`) → enum دیتابیس (`sponsored_card`). */
export function creativeTypeDb(value) {
  return SLUG_TO_DB[value] ?? value
}

/**
 * آرایه enum سفارشی را pg معمولاً به‌صورت رشته (`{banner,text_link}`) برمی‌گرداند،
 * نه Array؛ هر دو شکل را به لیست یکسان تبدیل می‌کنیم.
 */
export function parseAllowedTypes(value) {
  if (Array.isArray(value)) return value
  return String(value ?? '')
    .replace(/^\{|\}$/g, '')
    .split(',')
    .map((item) => item.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
}

/**
 * آیا این جایگاه قالب داده‌شده را می‌پذیرد؟
 * `placement` ردیف ad_placements است و allowed_types آرایه enum دیتابیس.
 */
export function placementAccepts(placement, type) {
  const dbType = SLUG_TO_DB[type] ?? type
  return parseAllowedTypes(placement?.allowed_types).includes(dbType)
}

/**
 * پیام فارسی برای جایگاه‌هایی که این قالب را نمی‌پذیرند؛ null یعنی همه سازگارند.
 * برای فرم‌ها به‌صورت خطای فیلد و برای تأیید به‌صورت ۴۰۹ با پیام روشن استفاده می‌شود.
 */
export function placementFormatError(placements, type) {
  const rejected = (placements ?? []).filter((placement) => !placementAccepts(placement, type))
  if (!rejected.length) return null

  const labels = rejected
    .map((placement) => `«${placement.label_fa ?? placement.code}»`)
    .join('، ')
  return `قالب «${CREATIVE_TYPE_LABELS[type] ?? type}» در ${labels} پذیرفته نمی‌شود.`
}
