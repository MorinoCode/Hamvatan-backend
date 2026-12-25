import { isIP } from 'node:net'

// `TRUST_PROXY=true` یعنی «هر هدر X-Forwarded-For را باور کن». در آن حالت مهاجم
// با فرستادن یک IP جعلی در هر درخواست، کلید rate limit را عوض می‌کند و همه‌ی
// سقف‌ها (ورود، 2FA، آپلود، گزارش) بی‌اثر می‌شوند. بنابراین مقدار خاموش/روشن
// کافی نیست: باید بدانیم کدام آدرس‌ها واقعاً پروکسی ما هستند.
//
// مقدار مجاز:
//   false | خالی        → هدر XFF کامل نادیده گرفته می‌شود (پیش‌فرض امن)
//   loopback            → فقط 127.0.0.0/8 و ::1 (پروکسی روی همان ماشین)
//   uniquelocal         → فقط شبکه‌های خصوصی (پروکسی داخل شبکه داخلی)
//   linklocal           → فقط 169.254.0.0/16 و fe80::/10
//   <ip یا CIDR,...>    → فهرست صریح، مثلاً "10.0.0.0/8,192.168.10.5"
//
// استفاده از aliasها همان معنی proxy-addr است، پس رفتار کتابخانه و کانفیگ ما
// دقیقاً یکی است.

const ALIASES = new Set(['loopback', 'linklocal', 'uniquelocal'])
const DISABLED = new Set(['', '0', 'false', 'no', 'off'])
const ENABLED_WITHOUT_LIST = new Set(['1', 'true', 'yes', 'on', 'all', '*'])

function assertEntry(entry) {
  if (ALIASES.has(entry)) return

  const [address, prefix] = entry.split('/')
  const family = isIP(address)
  if (!family) {
    throw new Error(
      `TRUST_PROXY نامعتبر است: «${entry}» یک IP یا CIDR نیست. فهرست پروکسی‌های مورد اعتماد را بدهید، مثلاً TRUST_PROXY=loopback یا TRUST_PROXY="10.0.0.0/8".`,
    )
  }

  if (prefix !== undefined) {
    const max = family === 6 ? 128 : 32
    if (!/^\d+$/.test(prefix)) {
      throw new Error(`TRUST_PROXY نامعتبر است: پیشوند «${prefix}» در «${entry}» باید عددی بین ۱ و ${max} باشد.`)
    }
    const bits = Number(prefix)
    if (!Number.isInteger(bits) || bits < 1 || bits > max) {
      throw new Error(`TRUST_PROXY نامعتبر است: پیشوند «${prefix}» در «${entry}» باید بین ۱ و ${max} باشد.`)
    }
  }

}

/**
 * ورودی محیطی را به مقداری که Fastify/proxy-addr می‌فهمد تبدیل می‌کند.
 * خطای صریح در استارتاپ بهتر از سکوت امنیتی است: اگر مقدار مبهم باشد، سرور
 * بالا نمی‌آید و پیام می‌گوید چه چیزی را اصلاح کنید.
 */
export function parseTrustProxy(raw, { isProduction = false } = {}) {
  const value = String(raw ?? '').trim()
  const lower = value.toLowerCase()

  if (DISABLED.has(lower)) return false

  if (ENABLED_WITHOUT_LIST.has(lower)) {
    throw new Error(
      'TRUST_PROXY=true مجاز نیست: همه‌ی هدرهای X-Forwarded-For باور می‌شوند و rate limit با IP جعلی دور زده می‌شود. ' +
        'به‌جایش TRUST_PROXY=loopback (پروکسی روی همین ماشین) یا فهرست CIDR پروکسی‌های خود را بدهید، ' +
        `مثلاً TRUST_PROXY="10.0.0.0/8,192.168.10.5"${isProduction ? '' : ' — برای اجرای بدون پروکسی همان TRUST_PROXY=false کافی است'}.`,
    )
  }

  const entries = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)

  if (entries.length === 0) return false
  for (const entry of entries) assertEntry(entry)

  return entries
}

/** آیا XFF اصلاً خوانده می‌شود؟ برای لاگ/سلامت و تست‌ها. */
export function trustsForwardedFor(trustProxy) {
  return Array.isArray(trustProxy) ? trustProxy.length > 0 : trustProxy === true
}
