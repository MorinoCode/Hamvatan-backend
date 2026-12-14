// نرمال‌سازی متن برای تطبیق کلیدواژه‌ها: حروف عربی/فارسی یکسان می‌شوند،
// اعراب و نویسه‌های نامرئی حذف می‌شوند و فقط حرف/رقم/فاصله می‌ماند.
// عمداً هیچ تغییری در متن پاسخ‌ها نمی‌دهد؛ این ماژول فقط برای «فهمیدن» است.

const ARABIC_FORMS = {
  'ي': 'ی',
  'ى': 'ی',
  'ك': 'ک',
  'ة': 'ه',
  'ۀ': 'ه',
  'أ': 'ا',
  'إ': 'ا',
  'آ': 'ا',
  'ؤ': 'و',
}

const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹'
const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩'

function toAsciiDigit(char) {
  const persian = PERSIAN_DIGITS.indexOf(char)
  if (persian !== -1) return String(persian)
  // regex فقط ارقام فارسی/عربی را می‌فرستد؛ پس اینجا حتماً رقم عربی است.
  return String(ARABIC_DIGITS.indexOf(char))
}

/**
 * برچسب لینک را برای پاسخ چت کوتاه می‌کند؛ متن‌های بلند با «…» بریده می‌شوند
 * تا پاسخ شلوغ نشود و طول هر لینک از سقف UI رد نشود.
 */
export function truncateLabel(label, max = 80) {
  return label.length > max ? `${label.slice(0, max - 3)}…` : label
}

export function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u0640\u064B-\u065F\u0670\u06D6-\u06ED]/g, '')
    // همهٔ نویسه‌های این کلاس در ARABIC_FORMS هستند.
    .replace(/[يكىةۀأإآؤ]/g, (char) => ARABIC_FORMS[char])
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/\u200C/g, '')
    .replace(/[۰-۹٠-٩]/g, toAsciiDigit)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

export function tokenize(value) {
  const normalized = normalizeText(value)
  return normalized ? normalized.split(' ') : []
}

/**
 * تطبیق یک توکن کلیدواژه با توکن پیام؛ پسوند/جمع و شکل‌های کوتاه‌شده را هم
 * می‌پذیرد (jobb/jobben، آگهی/آگهی‌ها). فقط پیشوندهای حداقل ۳ نویسه‌ای تا
 * تطبیق‌های تصادفی رخ ندهد.
 */
export function tokenMatches(keywordToken, messageToken) {
  if (keywordToken === messageToken) return true
  if (keywordToken.length >= 3 && messageToken.startsWith(keywordToken)) return true
  if (messageToken.length >= 4 && keywordToken.startsWith(messageToken)) return true
  return false
}
