import { createHash, randomBytes } from 'node:crypto'
import { Secret, TOTP } from 'otpauth'

const ISSUER = 'Hamvatan.se'
const PERIOD = 30

export function hashToken(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

export function createChallengeToken() {
  return randomBytes(32).toString('base64url')
}

export function newTotpSecret() {
  return new Secret({ size: 20 }).base32
}

export function totpFor(secret, email) {
  return new TOTP({
    issuer: ISSUER,
    label: email,
    algorithm: 'SHA1',
    digits: 6,
    period: PERIOD,
    secret: Secret.fromBase32(secret),
  })
}

/** خروجی: شماره گام زمانی یا null. پنجره ±۱ گام برای اختلاف ساعت مجاز است. */
export function verifyTotp(secret, email, token) {
  if (!secret || !/^\d{6}$/.test(String(token ?? ''))) return null
  const totp = totpFor(secret, email)
  const delta = totp.validate({ token: String(token), window: 1 })
  if (delta === null) return null
  return Math.floor(Date.now() / 1000 / PERIOD) + delta
}

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function createRecoveryCodes(count = 10) {
  return Array.from({ length: count }, () => {
    let raw = ''
    for (let i = 0; i < 8; i += 1) {
      raw += RECOVERY_ALPHABET[randomBytes(1)[0] % RECOVERY_ALPHABET.length]
    }
    return `${raw.slice(0, 4)}-${raw.slice(4)}`
  })
}

export function normalizeRecoveryCode(code) {
  return String(code ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
}

export function hashRecoveryCode(code) {
  return hashToken(normalizeRecoveryCode(code))
}
