import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { normalizeText, tokenMatches, tokenize } from './text.js'
import { SUPPORTED_LANGUAGES } from './language.js'

// دانش چت در یک فایل مستقل (`backend/data/chatbot-knowledge.json`) نگه داشته
// می‌شود تا ویرایش محتوا نیازی به تغییر کد نداشته باشد. فایل در استارتاپ
// خوانده و اعتبارسنجی می‌شود؛ خرابی ساختار با پیام روشن سرور را بالا نمی‌آورد.
//
// بازیابی، محلی و قطعی است: هر مدخل کلیدواژه‌های سه‌زبانه دارد و بهترین تطبیق
// انتخاب می‌شود. هیچ سرویس بیرونی، کلید API یا مدل زبانی در این مسیر نیست.

const KNOWLEDGE_PATH = fileURLToPath(new URL('../../../data/chatbot-knowledge.json', import.meta.url))

const REQUIRED_LANGUAGES = SUPPORTED_LANGUAGES

function assertLocalized(value, label) {
  if (!value || typeof value !== 'object') {
    throw new Error(`چت‌بات: «${label}» باید برای هر سه زبان مقدار داشته باشد.`)
  }
  for (const language of REQUIRED_LANGUAGES) {
    if (typeof value[language] !== 'string' || !value[language].trim()) {
      throw new Error(`چت‌بات: ترجمهٔ «${language}» برای «${label}» خالی است.`)
    }
  }
}

function assertLink(link, entryId) {
  if (!link || typeof link.to !== 'string' || !link.to.startsWith('/') || link.to.startsWith('//')) {
    throw new Error(`چت‌بات: لینک نامعتبر در «${entryId}» (فقط مسیر داخلی مجاز است).`)
  }
  assertLocalized(link.labels, `${entryId}.links.labels`)
}

function compileEntry(entry, index) {
  if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id) {
    throw new Error(`چت‌بات: مدخل شمارهٔ ${index} شناسه (id) ندارد.`)
  }
  if (!Array.isArray(entry.keywords) || entry.keywords.length === 0) {
    throw new Error(`چت‌بات: مدخل «${entry.id}» کلیدواژه ندارد.`)
  }
  assertLocalized(entry.answers, `${entry.id}.answers`)
  assertLocalized(entry.chip, `${entry.id}.chip`)
  if (entry.live && !['news', 'counts'].includes(entry.live)) {
    throw new Error(`چت‌بات: مقدار live نامعتبر در «${entry.id}».`)
  }

  const links = Array.isArray(entry.links) ? entry.links : []
  for (const link of links) assertLink(link, entry.id)

  return {
    id: entry.id,
    live: entry.live ?? null,
    answers: entry.answers,
    chip: entry.chip,
    links,
    keywords: entry.keywords
      .map((keyword) => normalizeText(keyword))
      .filter((keyword) => keyword.length > 0),
  }
}

export function loadKnowledge(filePath = KNOWLEDGE_PATH) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (error) {
    throw new Error(`چت‌بات: خواندن فایل دانش ممکن نشد (${error.message}).`)
  }

  const defaults = parsed?.defaults
  if (!defaults) throw new Error('چت‌بات: بخش defaults در فایل دانش نیست.')
  assertLocalized(defaults.greeting, 'defaults.greeting')
  assertLocalized(defaults.fallback, 'defaults.fallback')
  assertLocalized(defaults.refused, 'defaults.refused')
  assertLocalized(defaults.privacy, 'defaults.privacy')

  const entries = (Array.isArray(parsed.entries) ? parsed.entries : []).map(compileEntry)
  if (entries.length === 0) throw new Error('چت‌بات: هیچ مدخلی در فایل دانش نیست.')

  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const suggestionIds = (Array.isArray(defaults.suggestions) ? defaults.suggestions : []).filter((id) =>
    byId.has(id),
  )

  return {
    defaults,
    entries,
    byId,
    suggestionIds,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
  }
}

export const knowledge = loadKnowledge()

/**
 * امتیاز یک مدخل: بهترین کلیدواژهٔ منطبق + پاداش کوچک برای تطبیق‌های بیشتر.
 * جمع‌کردن امتیاز همهٔ کلیدواژه‌ها باعث می‌شد مدخل‌های عام (مثل «کاریابی» با
 * چند مترادف) از مدخل دقیق («ثبت آگهی کاری») جلو بزنند؛ اینجا فقط قوی‌ترین
 * تطبیق تعیین‌کننده است و بقیه فقط نقش تساوی‌شکن دارند.
 */
function scoreEntry(entry, normalizedMessage, messageTokens) {
  let best = 0
  let matched = 0

  for (const keyword of entry.keywords) {
    const keywordTokens = keyword.split(' ')
    const allPresent = keywordTokens.every((keywordToken) =>
      messageTokens.some((messageToken) => tokenMatches(keywordToken, messageToken)),
    )
    if (!allPresent) continue

    matched += 1
    const keywordScore = 2 + (keywordTokens.length - 1) * 1.5 + (normalizedMessage.includes(keyword) ? 1 : 0)
    if (keywordScore > best) best = keywordScore
  }

  if (!matched) return 0
  return Math.min(best + (matched - 1) * 0.1, 12)
}

/**
 * بهترین مدخل برای پیام؛ اگر هیچ تطبیقی نبود null.
 * @returns {{ entry: (typeof knowledge.entries)[number], score: number } | null}
 */
export function findEntry(message) {
  const normalizedMessage = normalizeText(message)
  const messageTokens = tokenize(message)
  if (!messageTokens.length) return null

  let best = null
  for (const entry of knowledge.entries) {
    const score = scoreEntry(entry, normalizedMessage, messageTokens)
    if (score < 2) continue
    if (!best || score > best.score) best = { entry, score }
  }

  return best
}

export function localized(texts, language) {
  return texts[language] ?? texts.fa
}

export function resolveLinks(entry, language) {
  return entry.links.map((link) => ({ to: link.to, label: localized(link.labels, language) }))
}

/** پیشنهادها از مدخل‌های ثابت ساخته می‌شوند؛ مدخل جاری تکرار نمی‌شود. */
export function resolveSuggestions(language, excludeId = '') {
  return knowledge.suggestionIds
    .filter((id) => id !== excludeId)
    .slice(0, 3)
    .map((id) => {
      const entry = knowledge.byId.get(id)
      const label = localized(entry.chip, language)
      return { label, message: label }
    })
}
