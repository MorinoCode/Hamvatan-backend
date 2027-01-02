import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { Secret, TOTP } from 'otpauth'
import { config } from '../config.js'

const ISSUER = 'Hamvatan.se'
const PERIOD = 30
const TOTP_ENC_PREFIX = 'enc:v1:'

function totpKeyBuffer() {
  return createHash('sha256').update(String(config.auth.totpEncryptionKey)).digest()
}

/** رمزنگاری کلید TOTP پیش از ذخیره در دیتابیس (AES-256-GCM). */
export function encryptTotpSecret(plaintext) {
  const raw = String(plaintext ?? '')
  if (!raw || raw.startsWith(TOTP_ENC_PREFIX)) return raw
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', totpKeyBuffer(), iv)
  const encrypted = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${TOTP_ENC_PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`
}

/** رمزگشایی کلید TOTP از دیتابیس؛ با مقادیر Base32 قدیمی هم سازگار است. */
export function decryptTotpSecret(stored) {
  const raw = String(stored ?? '')
  if (!raw) return ''
  if (!raw.startsWith(TOTP_ENC_PREFIX)) return raw
  const parts = raw.slice(TOTP_ENC_PREFIX.length).split(':')
  if (parts.length !== 3) return ''
  try {
    const [ivHex, tagHex, dataHex] = parts
    const decipher = createDecipheriv('aes-256-gcm', totpKeyBuffer(), Buffer.from(ivHex, 'hex'))
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'))
    return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8')
  } catch {
    return ''
  }
}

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
  const plain = decryptTotpSecret(secret)
  return new TOTP({
    issuer: ISSUER,
    label: email,
    algorithm: 'SHA1',
    digits: 6,
    period: PERIOD,
    secret: Secret.fromBase32(plain),
  })
}

/** خروجی: شماره گام زمانی یا null. پنجره ±۱ گام برای اختلاف ساعت مجاز است. */
export function verifyTotp(secret, email, token) {
  const plain = decryptTotpSecret(secret)
  if (!plain || !/^\d{6}$/.test(String(token ?? ''))) return null
  const totp = totpFor(plain, email)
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
