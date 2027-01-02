import { inspectMessage } from './guard.js'
import { detectLanguage } from './language.js'
import {
  findEntry,
  knowledge,
  localized,
  resolveLinks,
  resolveSuggestions,
} from './knowledge.js'
import { readSiteSnapshot } from './siteContext.js'
import { normalizeText, truncateLabel } from './text.js'

// پاسخ‌دهی چت: بازرسی ورودی → تشخیص زبان → بازیابی محلی از فایل دانش →
// افزودن داده‌ی زندهٔ سایت. خروجی همیشه متن ساده است (نه HTML) و لینک‌ها فقط
// مسیر داخلی‌اند؛ رندر نهایی با React و بدون dangerouslySetInnerHTML انجام می‌شود.

const NUMBER_FORMATTERS = {
  fa: new Intl.NumberFormat('fa-IR'),
  sv: new Intl.NumberFormat('sv-SE'),
  en: new Intl.NumberFormat('en-GB'),
}

const GREETING_WORDS = new Set([
  'سلام',
  'درود',
  'hi',
  'hello',
  'hey',
  'hej',
  'hejsan',
  'tja',
])

const GREETING_PHRASES = new Set([
  'سلام علیکم',
  'god dag',
])

const ZERO_NEWS = {
  fa: 'هنوز خبری روی سایت منتشر نشده است. به‌محض انتشار، در بخش اخبار دیده می‌شود.',
  sv: 'Inga nyheter har publicerats på sajten än. De syns under Nyheter så snart de publiceras.',
  en: 'No news has been published on the site yet. It will appear in the News section as soon as it is.',
}

const EMPTY_SITE = {
  fa: 'هنوز محتوای منتشرشده‌ای روی سایت نیست؛ بخش‌ها آماده‌اند و محتوا بعد از تأیید تیم منتشر می‌شود.',
  sv: 'Det finns ännu inget publicerat innehåll på sajten; delarna är klara och innehållet publiceras efter teamets granskning.',
  en: 'There is no published content on the site yet; the sections are ready and content is published after the team reviews it.',
}

function formatNumber(language, value) {
  // detectLanguage فقط fa/sv/en برمی‌گرداند و هر سه فرمتر تعریف شده‌اند.
  return NUMBER_FORMATTERS[language].format(value)
}

function renderCounts(counts, language) {
  const { news, jobs, classifieds, businesses } = counts
  if (news + jobs + classifieds + businesses === 0) return EMPTY_SITE[language]

  if (language === 'sv') {
    return `Läget just nu: ${formatNumber(language, news)} publicerade nyheter, ${formatNumber(language, jobs)} aktiva jobbannonser, ${formatNumber(language, classifieds)} annonser och ${formatNumber(language, businesses)} företag.`
  }
  if (language === 'en') {
    return `Right now the site has ${formatNumber(language, news)} published news stories, ${formatNumber(language, jobs)} active job ads, ${formatNumber(language, classifieds)} classified ads and ${formatNumber(language, businesses)} businesses.`
  }
  return `وضعیت فعلی سایت: ${formatNumber(language, news)} خبر منتشرشده، ${formatNumber(language, jobs)} آگهی کاری فعال، ${formatNumber(language, classifieds)} آگهی متفرقه و ${formatNumber(language, businesses)} کسب‌وکار.`
}

function isGreeting(message) {
  const normalized = normalizeText(message)
  if (!normalized) return false
  if (GREETING_PHRASES.has(normalized)) return true
  const tokens = normalized.split(' ').filter(Boolean)
  return tokens.length > 0 && tokens.length <= 3 && tokens.every((token) => GREETING_WORDS.has(token))
}

function baseResult(language, intent) {
  return {
    language,
    intent,
    refused: false,
    links: [],
    suggestions: resolveSuggestions(language),
  }
}

function refusal(language, key, intent) {
  return {
    ...baseResult(language, intent),
    refused: true,
    reply: localized(knowledge.defaults[key], language),
  }
}

/**
 * @param {string} rawMessage پیام خام کاربر (حداکثر طول در مسیر API بررسی شده)
 */
export async function answerChat(rawMessage) {
  const message = String(rawMessage ?? '').replace(/\s+/g, ' ').trim()
  const language = detectLanguage(message)
  const guard = inspectMessage(message)

  if (guard === 'injection') return refusal(language, 'refused', 'refused')
  if (guard === 'personal-data') return refusal(language, 'privacy', 'privacy')

  const match = findEntry(message)

  // سؤال شخصی/بی‌ربط فقط وقتی رد می‌شود که دانش سایت جواب محکمی نداشته باشد؛
  // مثلاً «قوانین کار در سوئد» با اینکه واژهٔ «کار» دارد، به بخش کاریابی ربطی
  // ندارد ولی «خبر سیاسی سوئد» هنوز دربارهٔ بخش اخبار است.
  if (guard === 'off-topic' && (!match || match.score < 2)) {
    return refusal(language, 'refused', 'refused')
  }

  if (!match) {
    if (isGreeting(message)) {
      return {
        ...baseResult(language, 'greeting'),
        reply: localized(knowledge.defaults.greeting, language),
      }
    }
    return {
      ...baseResult(language, 'fallback'),
      reply: localized(knowledge.defaults.fallback, language),
    }
  }

  const entry = match.entry
  let reply = localized(entry.answers, language)
  let links = resolveLinks(entry, language)

  if (entry.live === 'news') {
    const snapshot = await readSiteSnapshot()
    if (snapshot.latestNews.length) {
      reply += `\n\n${snapshot.latestNews.map((item) => `• «${item.title}»`).join('\n')}`
      links = [
        ...snapshot.latestNews.map((item) => ({
          to: `/news/${item.slug}`,
          label: item.title,
        })),
        ...links,
      ]
    } else {
      reply = ZERO_NEWS[language]
    }
  }

  if (entry.live === 'counts') {
    const snapshot = await readSiteSnapshot()
    if (snapshot.counts) reply += `\n\n${renderCounts(snapshot.counts, language)}`
  }

  return {
    ...baseResult(language, entry.id),
    reply,
    // لینک‌ها فقط مسیر داخلی‌اند؛ سقف تعداد برای جلوگیری از پاسخ شلوغ.
    links: links.slice(0, 4).map((link) => ({
      to: link.to,
      label: truncateLabel(link.label),
    })),
    suggestions: resolveSuggestions(language, entry.id),
  }
}
