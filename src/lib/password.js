import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const scrypt = promisify(scryptCallback)

// scrypt در Node بدون وابستگی بومی موجود است؛ پارامترها بالاتر از حداقل OWASP
// انتخاب شده‌اند (N=2^15, r=8, p=1 ≈ ۳۲ مگابایت حافظه و چند ده میلی‌ثانیه CPU).
export const SCRYPT_PARAMS = { N: 32_768, r: 8, p: 1 }
const KEY_LENGTH = 64
const MAX_MEMORY = 128 * 1024 * 1024
const SCHEME = 'scrypt'

function encode(password, salt, derived, params) {
  return [SCHEME, params.N, params.r, params.p, salt.toString('base64'), derived.toString('base64')].join('$')
}

export async function hashPassword(password) {
  const salt = randomBytes(16)
  const derived = await scrypt(password.normalize('NFKC'), salt, KEY_LENGTH, { ...SCRYPT_PARAMS, maxmem: MAX_MEMORY })
  return encode(password, salt, derived, SCRYPT_PARAMS)
}

/**
 * بررسی رمز در برابر رشته ذخیره‌شده (`scrypt$N$r$p$salt$hash`).
 * خروجی همیشه شیء است تا خطای فرمت به استثنا تبدیل نشود (ورودی کاربر نیست).
 */
export async function verifyPassword(password, stored) {
  try {
    const parts = String(stored ?? '').split('$')
    if (parts.length !== 6) return { ok: false, needsRehash: false }

    const [scheme, n, r, p, saltBase64, hashBase64] = parts
    if (scheme !== SCHEME) return { ok: false, needsRehash: false }

    const expected = Buffer.from(hashBase64, 'base64')
    if (expected.length === 0) return { ok: false, needsRehash: false }

    const params = { N: Number(n), r: Number(r), p: Number(p) }
    if (!Number.isFinite(params.N) || !Number.isFinite(params.r) || !Number.isFinite(params.p)) {
      return { ok: false, needsRehash: false }
    }

    const actual = await scrypt(password.normalize('NFKC'), Buffer.from(saltBase64, 'base64'), expected.length, {
      ...params,
      maxmem: MAX_MEMORY,
    })

    const ok = actual.length === expected.length && timingSafeEqual(actual, expected)
    const needsRehash =
      ok &&
      (params.N !== SCRYPT_PARAMS.N || params.r !== SCRYPT_PARAMS.r || params.p !== SCRYPT_PARAMS.p || expected.length !== KEY_LENGTH)

    return { ok, needsRehash }
  } catch {
    return { ok: false, needsRehash: false }
  }
}

/**
 * وقتی ایمیل وجود ندارد هم باید همان هزینه‌ی CPU پرداخت شود تا زمان پاسخ
 * وجود/عدم وجود حساب را لو ندهد (user enumeration از راه timing).
 */
export const dummyHashPromise = hashPassword('timing-equalizer-not-a-real-password')
