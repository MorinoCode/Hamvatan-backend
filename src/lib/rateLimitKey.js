import { createHash } from 'node:crypto'
import { isIPv6 } from 'node:net'

// کلید rate limit با دو هدف:
//   ۱) درخواست وارد‌شده با شناسه کاربر شمرده شود، نه IP. کاربر پشت NAT با
//      همکارش سهمیه شریک ندارد و مهاجمی که چند IP دارد با عوض کردن IP از سقف
//      فرار نمی‌کند.
//   ۲) IPv6 روی /64 گروه شود تا چرخاندن آدرس داخل یک subnet سقف را دور نزند
//      (همان کاری که پیش‌فرض کتابخانه می‌کند، ولی با کلید هویتی).
// خروجی hash است؛ در جدول شمارنده‌ی مشترک هیچ IP/شناسه‌ی خامی ذخیره نمی‌شود.

const DEFAULT_IPV6_PREFIX = 64

function parseHextetSide(side) {
  if (!side) return []
  const groups = side.split(':')
  const out = []

  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]
    if (!group) return null

    if (group.includes('.')) {
      // IPv4 جاسازی‌شده فقط می‌تواند آخرین گروه باشد.
      if (index !== groups.length - 1) return null
      const octets = group.split('.').map((part) => Number(part))
      if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
        return null
      }
      out.push((((octets[0] << 8) | octets[1]) >>> 0).toString(16))
      out.push((((octets[2] << 8) | octets[3]) >>> 0).toString(16))
      continue
    }

    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null
    out.push(group)
  }

  return out
}

/** IPv6 را به ۸ عدد ۱۶ بیتی تبدیل می‌کند؛ null یعنی آدرس معتبر نیست. */
export function ipv6Hextets(ip) {
  const address = String(ip ?? '').split('%')[0]
  if (!address.includes(':')) return null

  const [left, right] = address.split('::')
  const head = parseHextetSide(left)
  const tail = right === undefined ? [] : parseHextetSide(right)
  if (!head || !tail) return null

  if (right === undefined) {
    if (head.length !== 8) return null
    return head.map((group) => Number.parseInt(group, 16))
  }

  const zeros = 8 - head.length - tail.length
  if (zeros < 1) return null
  return [...head, ...Array.from({ length: zeros }, () => '0'), ...tail].map((group) =>
    Number.parseInt(group, 16),
  )
}

/**
 * آدرس را برای کلید نرمال می‌کند: IPv4 ساده lowercase، IPv6 فقط تا پیشوند داده‌شده
 * (پیش‌فرض /64) و IPv4-mapped به IPv4 تبدیل می‌شود.
 */
export function normalizeAddressForRateLimit(ip, { prefixBits = DEFAULT_IPV6_PREFIX } = {}) {
  const raw = String(ip ?? '').trim()
  if (!raw) return 'unknown'

  const mapped = raw.replace(/^::ffff:/i, '')
  if (!isIPv6(mapped)) return mapped.toLowerCase()

  return maskedIpv6(mapped, prefixBits)
}

/**
 * ماسک IPv6 تا پیشوند داده‌شده. ورودی نامعتبر (که `net.isIPv6` رد می‌کند ولی
 * مستقیم هم صدا زده می‌شود) به lowercase خودِ آدرس برمی‌گردد.
 */
export function maskedIpv6(mapped, prefixBits = DEFAULT_IPV6_PREFIX) {
  const hextets = ipv6Hextets(mapped)
  if (!hextets) return String(mapped).toLowerCase()

  const isMapped = hextets.slice(0, 5).every((value) => value === 0) && hextets[5] === 0xffff
  if (isMapped) {
    return [
      hextets[6] >> 8,
      hextets[6] & 0xff,
      hextets[7] >> 8,
      hextets[7] & 0xff,
    ].join('.')
  }

  const bits = Math.min(Math.max(0, Math.trunc(prefixBits)), 128)
  const masked = hextets.map((value, index) => {
    const start = index * 16
    if (start + 16 <= bits) return value
    if (start >= bits) return 0
    const keep = bits - start
    return value & (0xffff << (16 - keep)) & 0xffff
  })

  return masked.map((value) => value.toString(16)).join(':')
}

/** کلید بر اساس آدرس IP خالص (بدون اعتماد به authUser، برای مسیرهای احراز هویت/توکن). */
export function ipRateLimitKey(request, { prefixBits = DEFAULT_IPV6_PREFIX } = {}) {
  const identity = `ip:${normalizeAddressForRateLimit(request?.ip, { prefixBits })}`
  return createHash('sha256').update(identity).digest('hex').slice(0, 40)
}

/** کلید نهایی: «کاربر اگر هست، وگرنه آدرس» — همیشه hash‌شده و کوتاه. */
export function rateLimitKey(request, { prefixBits = DEFAULT_IPV6_PREFIX } = {}) {
  const userId = request?.authUser?.id
  const identity = userId
    ? `user:${String(userId)}`
    : `ip:${normalizeAddressForRateLimit(request?.ip, { prefixBits })}`

  return createHash('sha256').update(identity).digest('hex').slice(0, 40)
}
