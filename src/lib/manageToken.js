import { createSign, createVerify } from 'node:crypto'
import { config } from '../config.js'
import { HttpError } from './httpError.js'

const ALGORITHM = 'RS256'
const TOKEN_TTL_SECONDS = 60 * 60 // 1 hour for email links
const MANAGE_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60 // 30 days for management tokens

// Load private/public keys from config (in production, use proper key management)
function getPrivateKey() {
  return config.jwt?.privateKey ?? `-----BEGIN PRIVATE KEY-----\n${config.JWT_SECRET}\n-----END PRIVATE KEY-----`
}

function getPublicKey() {
  return config.jwt?.publicKey ?? `-----BEGIN PUBLIC KEY-----\n${config.JWT_REFRESH_SECRET}\n-----END PUBLIC KEY-----`
}

/**
 * مسیرهای email-link / email-token/exchange فقط وقتی فعال‌اند که `config.jwt` (جفت‌کلید RSA)
 * تنظیم شده باشد. بدون آن، JWT_SECRET رشتهٔ خام است و امضا خطای ۵۰۰ می‌دهد؛ صریحاً ۵۰۱ می‌دهیم.
 */
export function assertEmailLinkEnabled() {
  if (!config.jwt?.privateKey || !config.jwt?.publicKey) {
    throw new HttpError(501, 'لینک مدیریت ایمیلی فعال نیست', { code: 'email_link_disabled' })
  }
}

/**
 * Sign a payload with RS256, returning a compact JWS.
 * @param {object} payload
 * @returns {string}
 */
export function signManageToken(payload) {
  const header = Buffer.from(JSON.stringify({ alg: ALGORITHM, typ: 'JWT' })).toString('base64url')
  const payloadB64 = Buffer.from(JSON.stringify({ ...payload, iat: Math.floor(Date.now() / 1000) })).toString('base64url')
  const signingInput = `${header}.${payloadB64}`

  const sign = createSign('RSA-SHA256')
  sign.update(signingInput)
  const signature = sign.sign(getPrivateKey(), 'base64url')

  return `${signingInput}.${signature}`
}

/**
 * Verify a JWS and return the payload if valid.
 * @param {string} token
 * @returns {{ valid: boolean; payload?: object; error?: string }}
 */
export function verifyManageToken(token) {
  const parts = token.split('.')
  if (parts.length !== 3) return { valid: false, error: 'Invalid token format' }

  const [headerB64, payloadB64, signature] = parts
  const signingInput = `${headerB64}.${payloadB64}`

  try {
    const verify = createVerify('RSA-SHA256')
    verify.update(signingInput)
    const valid = verify.verify(getPublicKey(), signature, 'base64url')
    if (!valid) return { valid: false, error: 'Invalid signature' }

    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString())
    const now = Math.floor(Date.now() / 1000)
    if (payload.exp && payload.exp < now) return { valid: false, error: 'Token expired' }
    if (payload.nbf && payload.nbf > now) return { valid: false, error: 'Token not yet valid' }

    return { valid: true, payload }
  } catch {
    return { valid: false, error: 'Invalid token' }
  }
}

/**
 * Generate a short-lived email manage link token (1 hour TTL).
 * @param {string} listingId
 * @param {'job'|'classified'} kind
 * @param {string} contactEmail
 * @returns {string}
 */
export function generateEmailManageToken(listingId, kind, contactEmail) {
  return signManageToken({
    sub: listingId,
    kind,
    email: contactEmail,
    type: 'email_manage_link',
    exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS,
  })
}

/**
 * Generate a long-lived management token (30 days TTL).
 * @param {string} listingId
 * @param {'job'|'classified'} kind
 * @returns {string}
 */
export function generateManagementToken(listingId, kind) {
  return signManageToken({
    sub: listingId,
    kind,
    type: 'management',
    exp: Math.floor(Date.now() / 1000) + MANAGE_TOKEN_TTL_SECONDS,
  })
}

/**
 * Exchange an email manage link token for a new management token.
 * @param {string} emailToken
 * @returns {{ valid: boolean; managementToken?: string; error?: string }}
 */
export function exchangeEmailTokenForManagementToken(emailToken) {
  const result = verifyManageToken(emailToken)
  if (!result.valid) return { valid: false, error: result.error }

  const payload = result.payload
  if (payload.type !== 'email_manage_link') return { valid: false, error: 'Invalid token type' }

  const managementToken = generateManagementToken(payload.sub, payload.kind)
  return { valid: true, managementToken }
}