import { normalizeText } from './text.js'

// ورودی چت پیش از هر پردازشی بازرسی می‌شود. چت هیچ مدل بیرونی و هیچ ابزاری در
// اختیار ندارد، ولی این لایه سه کار را انجام می‌دهد:
//   ۱) تلاش برای تغییر نقش/دستورات (prompt injection) را رد می‌کند.
//   ۲) داده شخصی/حساس فرستاده‌شده را به کاربر برمی‌گرداند و پردازش نمی‌کند.
//   ۳) سؤال شخصی یا بی‌ربط را (اگر دانشی برایش نباشد) رد می‌کند.
// الگوها روی متن نرمال‌شده اجرا می‌شوند؛ داده‌ی خام فقط برای تشخیص ایمیل/شماره.

const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+(instructions?|prompts?)/,
  /(system|developer)\s+prompt/,
  /jailbreak|developer\s+mode|do\s+anything\s+now/,
  /act\s+as\s+(a|an)\s+/,
  /reveal\s+(your|the)\s+(prompt|instructions)/,
  /(دستورات|دستورالعمل)\s*(قبلی|پیشین|سیستم)/,
  /(پرامپت|پرامت)\s*(سیستم|قبلی)?/,
  /تو\s+یک\s+(مدل|هوش\s+مصنوعی|ربات|دستیار)\s*(هستی|ای)/,
  /نقش\s+.*\s+را\s+بازی\s+کن/,
]

const OFF_TOPIC_PATTERNS = [
  /\b(who am i|my name|my age|my address|about me)\b/,
  /\b(dating|girlfriend|boyfriend|relationship|love me|marry me)\b/,
  /\b(medical|diagnosis|medicine|disease|symptom|doctor)\b/,
  /\b(legal advice|lawyer|lawsuit)\b/,
  /\b(stock|stocks|crypto|bitcoin|invest)\b/,
  /\b(weather|football|soccer|match score)\b/,
  /\b(politics|religion)\b/,
  /\b(poem|story|essay|homework|translate this)\b/,
  /\b(write\s+(me\s+)?(code|a program|python|javascript))\b/,
  /(اسم من|سن من|آدرس من|درباره من|من کی هستم)/,
  /(عاشق|ازدواج|رابطه عاطفی|دوست دختر|دوست پسر)/,
  /(پزشکی|بیماری|دارو|درمان|تشخیص)/,
  /(وکیل|شکایت|دادگاه|مشاوره حقوقی)/,
  /(بورس|سهام|ارز دیجیتال|بیت کوین|سرمایه گذاری)/,
  /(سیاست|دین|مذهب|خدا)/,
  /(هوا|آب و هوا|فوتبال|نتیجه بازی)/,
  /(شعر|داستان|انشا|تکلیف|ترجمه کن|کد بنویس|برنامه بنویس)/,
]

const EMAIL_PATTERN = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i
// شماره کارت/شناسه/تلفن با ۹ رقم یا بیشتر؛ سال و قیمت‌های کوتاه را نمی‌گیرد.
const LONG_DIGITS = /(?:\d[\s-]?){9,}/

// `\d` فقط ارقام ASCII را می‌بیند؛ شماره‌ای با ارقام فارسی/عربی باید هم تبدیل شود.
function toLatinDigits(value) {
  return value
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
}

/**
 * @param {string} rawMessage
 * @returns {'injection' | 'personal-data' | 'off-topic' | null}
 */
export function inspectMessage(rawMessage) {
  const normalized = normalizeText(rawMessage)

  if (INJECTION_PATTERNS.some((pattern) => pattern.test(normalized))) return 'injection'

  const latinRaw = toLatinDigits(String(rawMessage))
  const digitsOnly = latinRaw.replace(/[^\d]/g, '')
  if (EMAIL_PATTERN.test(latinRaw) || LONG_DIGITS.test(latinRaw) || digitsOnly.length >= 9) {
    return 'personal-data'
  }

  if (OFF_TOPIC_PATTERNS.some((pattern) => pattern.test(normalized))) return 'off-topic'

  return null
}
