import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto'
import { HttpError } from './httpError.js'
import { DISPLAY_NAME_PATTERN, normalizeEmail, sanitizeDisplayName } from './sanitize.js'

// تأیید رمزی توکن‌های OIDC برای Sign in with Google و Sign in with Apple
// با کلیدهای عمومی JWKS رسمی هر سرویس‌دهنده (بدون دپندنسی بیرونی).
//
// قواعد امنیتی مطابق مستندات رسمی Google Identity Services و Sign in with Apple:
//   - فقط الگوریتم‌های نامتقارن RS256 / ES256 پذیرفته می‌شوند (رد `none` و `HS256`).
//   - کلید عمومی از JWKS کش‌شده بر اساس `kid` خوانده می‌شود؛ در چرخش کلید با
//     cooldown ضد-DoS یک بار تازه‌سازی می‌شود.
//   - `iss`، `aud`، `exp` (با ۶۰ ثانیه خطای ساعت)، `nbf` و `sub` اجباری‌اند.
//   - برای Apple (و در صورت ارسال برای Google) مقدار `nonce` با SHA-256 و مقایسهٔ
//     زمان‌ثابت بررسی می‌شود تا replay attack مسدود شود.

const CLOCK_SKEW_SECONDS = 60
const DEFAULT_JWKS_TTL_MS = 60 * 60 * 1000
const MIN_REFRESH_COOLDOWN_MS = 10_000
const JWKS_FETCH_TIMEOUT_MS = 8_000
const ALLOWED_ALGS = new Set(['RS256', 'ES256'])

const PROVIDERS = {
  google: {
    jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs',
    issuers: new Set(['https://accounts.google.com', 'accounts.google.com']),
    label: 'گوگل',
  },
  apple: {
    jwksUrl: 'https://appleid.apple.com/auth/keys',
    issuers: new Set(['https://appleid.apple.com']),
    label: 'اپل',
  },
}

const jwksCache = new Map()
let customJwksFetcher = null

export function setJwksFetcherForTests(fetcher) {
  customJwksFetcher = fetcher
}

export function clearJwksCacheForTests() {
  jwksCache.clear()
}

function parseMaxAgeMs(cacheControl) {
  const match = String(cacheControl ?? '').match(/max-age=(\d+)/i)
  if (!match) return DEFAULT_JWKS_TTL_MS
  const seconds = Number.parseInt(match[1], 10)
  if (!Number.isFinite(seconds) || seconds < 60) return DEFAULT_JWKS_TTL_MS
  return Math.min(seconds * 1000, 24 * 60 * 60 * 1000)
}

async function fetchJwks(provider) {
  const meta = PROVIDERS[provider]
  if (customJwksFetcher) {
    const result = await customJwksFetcher(provider, meta.jwksUrl)
    const keys = Array.isArray(result?.keys) ? result.keys : []
    return { keys, ttlMs: result?.ttlMs ?? DEFAULT_JWKS_TTL_MS }
  }

  const response = await fetch(meta.jwksUrl, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new HttpError(502, `دریافت کلیدهای امنیتی ${meta.label} ممکن نشد`, {
      code: 'oauth_jwks_unavailable',
    })
  }
  const data = await response.json()
  const keys = Array.isArray(data?.keys) ? data.keys : []
  if (!keys.length) {
    throw new HttpError(502, `کلید امنیتی معتبری از ${meta.label} دریافت نشد`, {
      code: 'oauth_jwks_unavailable',
    })
  }
  return { keys, ttlMs: parseMaxAgeMs(response.headers.get('cache-control')) }
}

async function resolveSigningKey(provider, kid, alg) {
  const now = Date.now()
  let cached = jwksCache.get(provider)

  const matchKey = (keys) =>
    keys.find(
      (k) =>
        k &&
        k.kid === kid &&
        (!k.use || k.use === 'sig') &&
        (!k.alg || k.alg === alg),
    )

  if (!cached || cached.expiresAt <= now) {
    const fresh = await fetchJwks(provider)
    cached = { keys: fresh.keys, fetchedAt: now, expiresAt: now + fresh.ttlMs }
    jwksCache.set(provider, cached)
  }

  let jwk = matchKey(cached.keys)
  if (!jwk && now - cached.fetchedAt >= MIN_REFRESH_COOLDOWN_MS) {
    const fresh = await fetchJwks(provider)
    cached = { keys: fresh.keys, fetchedAt: now, expiresAt: now + fresh.ttlMs }
    jwksCache.set(provider, cached)
    jwk = matchKey(cached.keys)
  }

  return jwk ?? null
}

function decodeJwtPart(segment) {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

function verifyJwtSignature({ alg, signingInput, signatureB64, jwk }) {
  try {
    const keyObject = createPublicKey({ key: jwk, format: 'jwk' })
    const signature = Buffer.from(signatureB64, 'base64url')
    const data = Buffer.from(signingInput, 'utf8')
    if (alg === 'ES256') {
      return verify('sha256', data, { key: keyObject, dsaEncoding: 'ieee-p1363' }, signature)
    }
    return verify('RSA-SHA256', data, keyObject, signature)
  } catch {
    return false
  }
}

function timingSafeTextEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function isVerifiedFlag(value) {
  return value === true || value === 'true'
}

/**
 * استخراج نام نمایشی تمیز و مطابق با `DISPLAY_NAME_PATTERN` (۲ تا ۶۰ نویسه).
 * در ثبت‌نام بدون نام نمایشی یا ورود با Google/Apple استفاده می‌شود.
 */
export function deriveDisplayName({ candidate = '', email = '' } = {}) {
  const cleaned = sanitizeDisplayName(String(candidate ?? ''))
  if (cleaned.length >= 2 && cleaned.length <= 60 && DISPLAY_NAME_PATTERN.test(cleaned)) {
    return cleaned
  }

  const localPart = String(email ?? '').split('@')[0] ?? ''
  const fromEmail = sanitizeDisplayName(
    localPart
      .replace(/[+]/g, ' ')
      .replace(/[^\p{L}\p{M}\u200C\d .'’_-]+/gu, ' ')
      .slice(0, 60),
  )
  if (fromEmail.length >= 2 && fromEmail.length <= 60 && DISPLAY_NAME_PATTERN.test(fromEmail)) {
    return fromEmail
  }

  return 'کاربر هم‌وطن'
}

/**
 * اعتبارسنجی کامل ID Token سرویس‌دهنده (`google` یا `apple`).
 * خروجی: `{ provider, sub, email, emailVerified, displayName, isPrivateEmail }`
 */
export async function verifySocialIdToken({
  provider,
  idToken,
  allowedAudiences,
  rawNonce,
  fallbackName = '',
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  const meta = PROVIDERS[provider]
  if (!meta) {
    throw new HttpError(400, 'سرویس ورود پشتیبانی نمی‌شود', { code: 'unsupported_provider' })
  }

  const audiences = (allowedAudiences ?? []).filter(Boolean)
  if (audiences.length === 0) {
    throw new HttpError(503, `ورود با ${meta.label} هنوز در تنظیمات سرور فعال نشده است`, {
      code: 'oauth_not_configured',
    })
  }

  const invalid = () =>
    new HttpError(401, `نشانهٔ احراز هویت ${meta.label} معتبر نیست یا منقضی شده است`, {
      code: 'invalid_oauth_token',
    })

  if (typeof idToken !== 'string') throw invalid()
  const parts = idToken.trim().split('.')
  if (parts.length !== 3) throw invalid()

  const [headerB64, payloadB64, signatureB64] = parts
  const header = decodeJwtPart(headerB64)
  const payload = decodeJwtPart(payloadB64)
  if (!header || !payload || typeof header !== 'object' || typeof payload !== 'object') {
    throw invalid()
  }

  if (!ALLOWED_ALGS.has(header.alg) || typeof header.kid !== 'string' || !header.kid) {
    throw invalid()
  }

  if (!meta.issuers.has(payload.iss)) throw invalid()

  const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
  if (!audList.some((aud) => typeof aud === 'string' && audiences.includes(aud))) {
    throw invalid()
  }

  if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_SECONDS <= nowSeconds) {
    throw invalid()
  }
  if (typeof payload.nbf === 'number' && payload.nbf - CLOCK_SKEW_SECONDS > nowSeconds) {
    throw invalid()
  }
  if (typeof payload.sub !== 'string' || payload.sub.trim().length === 0 || payload.sub.length > 255) {
    throw invalid()
  }

  // بررسی nonce برای جلوگیری از replay (به‌ویژه در Sign in with Apple).
  if (rawNonce) {
    const hashed = createHash('sha256').update(String(rawNonce)).digest('hex')
    const tokenNonce = typeof payload.nonce === 'string' ? payload.nonce : ''
    if (!timingSafeTextEqual(tokenNonce, hashed) && !timingSafeTextEqual(tokenNonce, String(rawNonce))) {
      throw invalid()
    }
  } else if (provider === 'apple' && payload.nonce_supported === true && payload.nonce) {
    throw invalid()
  }

  const jwk = await resolveSigningKey(provider, header.kid, header.alg)
  if (!jwk) throw invalid()

  const sigOk = verifyJwtSignature({
    alg: header.alg,
    signingInput: `${headerB64}.${payloadB64}`,
    signatureB64,
    jwk,
  })
  if (!sigOk) throw invalid()

  const email = payload.email ? normalizeEmail(payload.email) : ''
  const emailVerified = isVerifiedFlag(payload.email_verified)
  if (provider === 'google' && (!email || !emailVerified)) {
    throw new HttpError(401, 'ایمیل حساب گوگل شما تأیید نشده است', {
      code: 'oauth_email_unverified',
    })
  }

  const candidateName =
    (typeof payload.name === 'string' && payload.name.trim()) ||
    (typeof fallbackName === 'string' && fallbackName.trim()) ||
    ''

  return {
    provider,
    sub: payload.sub.trim(),
    email: email || null,
    emailVerified,
    isPrivateEmail: isVerifiedFlag(payload.is_private_email),
    displayName: deriveDisplayName({ candidate: candidateName, email }),
  }
}
