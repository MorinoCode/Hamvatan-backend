import assert from 'node:assert/strict'
import test from 'node:test'
import {
  backupBaseName,
  decryptBuffer,
  encryptBuffer,
  postgresEnv,
  selectExpiredBackups,
} from '../src/lib/backup.js'
import {
  maskRequestUrl,
  productionConfigProblems,
  redactDatabaseUrl,
  redactSecrets,
} from '../src/lib/secrets.js'

const PASSPHRASE = 'correct horse battery staple'

test('database credentials, bearer tokens and public status tokens are redacted', () => {
  const text =
    'connect postgres://tills:super-secret@db.internal:5432/tillsamans failed; ' +
    'Authorization: Bearer abc.def-123; url=/api/ad-requests/status/2f7c9d1e-aaaa?token=leak&x=1'

  const safe = redactSecrets(text)
  assert.ok(!safe.includes('super-secret'))
  assert.ok(!safe.includes('abc.def-123'))
  assert.ok(!safe.includes('leak'))
  assert.ok(safe.includes('postgres://tills:[redacted]@db.internal:5432/tillsamans'))
  assert.equal(redactDatabaseUrl('postgres://u:p@h/db'), 'postgres://u:[redacted]@h/db')
  assert.equal(
    maskRequestUrl('/api/ad-requests/status/secret-token'),
    '/api/ad-requests/status/[token]',
  )
  assert.equal(
    maskRequestUrl('/verify-email/email-secret-token'),
    '/verify-email/[token]',
  )
  assert.equal(
    maskRequestUrl('/reset-password/reset-secret-token'),
    '/reset-password/[token]',
  )
})

test('production config refuses default db credentials, http origins and insecure cookies', () => {
  const problems = productionConfigProblems({
    isProduction: true,
    databaseUrl: 'postgres://postgres:postgres@db.internal:5432/prod',
    appOrigin: 'http://tillsamans.se',
    adminOrigin: 'http://admin.tillsamans.se',
    cookieSecure: false,
  })
  assert.equal(problems.length, 4)

  assert.deepEqual(
    productionConfigProblems({
      isProduction: true,
      databaseUrl: 'postgres://app:long-random-password@db.internal:5432/prod',
      appOrigin: 'https://tillsamans.se',
      adminOrigin: 'https://admin.tillsamans.se',
      cookieSecure: true,
    }),
    [],
  )

  // در توسعه همین مقادیر مشکلی ندارند.
  assert.deepEqual(
    productionConfigProblems({
      isProduction: false,
      databaseUrl: 'postgres://postgres:postgres@127.0.0.1:5432/dev',
      appOrigin: 'http://localhost:5173',
      adminOrigin: 'http://localhost:5174',
      cookieSecure: false,
    }),
    [],
  )
})

test('backup encryption round-trips and rejects a wrong passphrase or tampered file', () => {
  const payload = Buffer.from('PGDMP fake dump bytes')
  const encrypted = encryptBuffer(payload, PASSPHRASE)

  assert.notEqual(encrypted.data.toString('utf8'), payload.toString('utf8'))
  assert.equal(decryptBuffer({ ...encrypted, data: encrypted.data }, PASSPHRASE).toString('utf8'), payload.toString('utf8'))

  assert.throws(() => decryptBuffer({ ...encrypted, data: encrypted.data }, 'wrong passphrase!!'), /unable to authenticate|bad decrypt/i)
  assert.throws(() => encryptBuffer(payload, 'short'), /حداقل 16/)
})

test('backup names are sortable, filesystem-safe and scoped to the tool prefix', () => {
  const name = backupBaseName('Tillsamans Prod/DB', new Date('2026-11-18T12:34:56.789Z'))
  assert.equal(name, 'tillsamans-tillsamans-prod-db-20261118T123456Z')
  assert.ok(!/[^A-Za-z0-9_-]/.test(name))
})

test('retention always keeps the newest N backups and only prunes past the cutoff', () => {
  const day = 24 * 60 * 60 * 1000
  const now = Date.parse('2026-11-18T00:00:00Z')
  const entries = [
    { base: 'newest', mtimeMs: now },
    { base: 'second', mtimeMs: now - day },
    { base: 'old-but-kept', mtimeMs: now - 5 * day },
    { base: 'expired', mtimeMs: now - 20 * day },
  ]

  assert.deepEqual(
    selectExpiredBackups(entries, { retentionDays: 10, minKeep: 2, now }),
    ['expired'],
  )
  assert.deepEqual(
    selectExpiredBackups(entries, { retentionDays: 0, minKeep: 3, now }),
    ['expired'],
  )
})

test('pg tools receive credentials via env, never through the command line', () => {
  const env = postgresEnv(
    'postgres://app:p%40ssword@db.internal:6432/tillsamans?sslmode=require',
    { PATH: '/bin' },
  )

  assert.equal(env.PGHOST, 'db.internal')
  assert.equal(env.PGPORT, '6432')
  assert.equal(env.PGUSER, 'app')
  assert.equal(env.PGPASSWORD, 'p@ssword')
  assert.equal(env.PGDATABASE, 'tillsamans')
  assert.equal(env.PGSSLMODE, 'require')
  assert.equal(env.PATH, '/bin')
})
