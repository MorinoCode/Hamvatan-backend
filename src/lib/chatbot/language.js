// تشخیص زبان پیام کاربر بدون سرویس بیرونی: خط فارسی/عربی، سپس نشانه‌های
// سوئدی (å/ä/ö و واژه‌های پرتکرار) در برابر انگلیسی. اگر مطمئن نبودیم، زبان
// پیش‌فرض سایت (فارسی) انتخاب می‌شود تا پاسخ همیشه به فارسیِ درست برسد.

export const SUPPORTED_LANGUAGES = ['fa', 'sv', 'en']

const PERSIAN_CHAR = /[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/g
const LATIN_CHAR = /[A-Za-zÅÄÖåäö]/g

// واژه‌های نقش‌دار (stopword) که زبان را با دقت خوبی از هم جدا می‌کنند.
const SWEDISH_WORDS = new Set([
  'och', 'att', 'det', 'som', 'på', 'är', 'av', 'för', 'med', 'den', 'till',
  'inte', 'har', 'jag', 'du', 'vi', 'ni', 'kan', 'hur', 'vad', 'var', 'när',
  'varför', 'vilka', 'vilken', 'finns', 'jobb', 'annons', 'annonser', 'nyheter',
  'företag', 'sajten', 'hej', 'hejsan', 'tja', 'god', 'dag', 'tack', 'kostar', 'lägga', 'upp', 'söka',
])

const ENGLISH_WORDS = new Set([
  'the', 'and', 'is', 'are', 'was', 'were', 'to', 'of', 'for', 'with', 'about',
  'this', 'that', 'these', 'those', 'can', 'how', 'what', 'where', 'when', 'why',
  'which', 'do', 'does', 'i', 'you', 'we', 'they', 'my', 'your', 'have', 'has',
  'hello', 'thanks', 'cost', 'post', 'jobs', 'ads', 'news', 'site', 'business',
  'advertise', 'apply',
])

function countMatches(value, pattern) {
  return (value.match(pattern) ?? []).length
}

/**
 * @param {string} text
 * @returns {'fa' | 'sv' | 'en'}
 */
export function detectLanguage(text) {
  const value = String(text ?? '')
  const persian = countMatches(value, PERSIAN_CHAR)
  const latin = countMatches(value, LATIN_CHAR)

  // پیام فارسی، حتی با چند واژهٔ لاتین (مثل Hamvatan.se)، فارسی می‌ماند.
  if (!latin) return persian ? 'fa' : 'fa'
  if (persian > 0 && persian >= latin * 0.35) return 'fa'

  const lower = value.toLowerCase()
  // این خط فقط وقتی می‌رسد که latin > 0 باشد، پس match همیشه آرایه است.
  const words = lower.match(/[a-zåäö]+/g)
  let swedishScore = /[åäö]/.test(lower) ? 2 : 0
  let englishScore = 0

  for (const word of words) {
    if (SWEDISH_WORDS.has(word)) swedishScore += 1
    if (ENGLISH_WORDS.has(word)) englishScore += 1
  }

  if (swedishScore === 0 && englishScore === 0) return 'fa'
  return swedishScore > englishScore ? 'sv' : 'en'
}
