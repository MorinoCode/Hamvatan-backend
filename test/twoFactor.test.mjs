import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createRecoveryCodes,
  hashRecoveryCode,
  hashToken,
  newTotpSecret,
  normalizeRecoveryCode,
  totpFor,
  verifyTotp,
} from '../src/lib/twoFactor.js'

test('TOTP accepts the current step and rejects malformed tokens', () => {
  const secret = newTotpSecret()
  const totp = totpFor(secret, 'admin@example.com')
  const code = totp.generate()
  const step = verifyTotp(secret, 'admin@example.com', code)
  assert.equal(typeof step, 'number')
  assert.equal(verifyTotp(secret, 'admin@example.com', '000000'), null)
  assert.equal(verifyTotp(secret, 'admin@example.com', 'not-a-code'), null)
  assert.equal(verifyTotp(null, 'admin@example.com', code), null)
})

test('recovery codes are unique, normalized and hashed deterministically', () => {
  const codes = createRecoveryCodes()
  assert.equal(codes.length, 10)
  assert.equal(new Set(codes).size, 10)
  for (const code of codes) assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)

  const code = codes[0]
  assert.equal(normalizeRecoveryCode(` ${code.toLowerCase()} `), code.replace('-', ''))
  assert.equal(hashRecoveryCode(code), hashRecoveryCode(` ${code.toLowerCase()} `))
  assert.notEqual(hashRecoveryCode(code), hashRecoveryCode(codes[1]))
})

test('challenge tokens hash to a fixed-length digest', () => {
  const digest = hashToken('challenge-token')
  assert.match(digest, /^[a-f0-9]{64}$/)
  assert.equal(digest, hashToken('challenge-token'))
  assert.notEqual(digest, hashToken('challenge-token-2'))
})
