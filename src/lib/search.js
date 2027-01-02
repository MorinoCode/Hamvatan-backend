import { likeContains } from './queryParams.js'

// جست‌وجوی متنی فهرست‌های عمومی: یک قرارداد مشترک برای همهٔ routes تا ترتیب
// نتایج، تطبیق پیشوندی و امتیازدهی در همه‌جا یکسان بماند.
//
// چرا `to_tsquery` و نه `websearch_to_tsquery`: دومی عملگر پیشوندی `:*` ندارد
// و کلمهٔ نیمه‌کاره («بیمارست») فقط وقتی کامل شود پیدا می‌شد. توکن‌ها اینجا
// خودمان می‌سازیم (فقط حرف/رقم/زیرخط) تا هیچ کاراکتر نحوی به tsquery نرسد؛
// پس `to_tsquery` هم تزریق/خطای نحوی ندارد و هم پیشوند آخرین کلمه را می‌گیرد.

const MAX_TOKENS = 8
const TOKEN_SEPARATOR = /[^\p{L}\p{N}_]+/gu

/** عبارت کاربر → { tsquery, raw, like }؛ برای عبارت بی‌حرف، tsquery تهی است. */
export function buildSearch(value) {
  // عبارت تهی (null/undefined) هم باید بدون خطا به نتیجهٔ خالی برسد.
  const text = value === undefined || value === null ? '' : String(value)
  const tokens = []
  for (const token of text.split(TOKEN_SEPARATOR)) {
    if (!token) continue
    tokens.push(token)
    if (tokens.length === MAX_TOKENS) break
  }

  const tsquery = tokens.length
    ? tokens
        .map((token, index) => (index === tokens.length - 1 ? `${token}:*` : token))
        .join(' & ')
    : null

  return { tsquery, raw: value, like: likeContains(text) }
}

/**
 * امتیاز ارتباط: ts_rank_cd برداری + شباهت trigram عنوان + پاداش تطبیق مستقیم
 * عنوان/نام. `round(..., 6)` لازم است چون همین عدد در cursor ذخیره می‌شود و
 * مقایسهٔ دوبارهٔ آن باید دقیقاً همان مقدار باشد.
 */
export function relevanceScore({ vector, title, tsIndex, rawIndex, likeIndex, bonus = '' }) {
  return `round((
    coalesce(ts_rank_cd(${vector}, to_tsquery('simple', $${tsIndex})), 0)
    + 0.6 * similarity(${title}, $${rawIndex})
    + CASE WHEN ${title} ILIKE $${likeIndex} ESCAPE '\\' THEN 0.15 ELSE 0 END
    ${bonus}
  )::numeric, 6)`
}
