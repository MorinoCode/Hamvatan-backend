import assert from 'node:assert/strict'
import test from 'node:test'
import { assertCreativeConsistent } from '../src/lib/adCreative.js'
import { BACKUP_PREFIX, backupBaseName, decryptBuffer, encryptBuffer, postgresEnv, selectExpiredBackups, sha256 } from '../src/lib/backup.js'
import { rateLimitKey, ipv6Hextets, normalizeAddressForRateLimit } from '../src/lib/rateLimitKey.js'
import { assertProductionSecrets, maskRequestUrl, productionConfigProblems, redactDatabaseUrl, redactSecrets } from '../src/lib/secrets.js'
import {
  isNumericId,
  likeContains,
  parseBody,
  parseCursorQuery,
  parseQuery,
  pickString,
  validationError,
} from '../src/lib/queryParams.js'
import { loginSchema, signupSchema, validatePassword } from '../src/lib/validation.js'
import { requireRole, requireStepUp } from '../src/lib/authGuard.js'
import { pickLeastLoadedAssignee, toAssignee } from '../src/lib/assignment.js'
import { optionalBoundedText, assertImageDimensions, boundedText, findDuplicate, listingReceipt, moneyField, newListingSlug, nullableDimension, nullableImageUrl, optionalHttpUrl, optionalSlugField, emailField, slugField, priceFieldErrors } from '../src/lib/listingSubmission.js'
import { z } from 'zod'
import { issueAccountToken } from '../src/lib/accountTokens.js'
import { revokeSession } from '../src/lib/session.js'
import { PostgresRateLimitStore } from '../src/lib/rateLimitStore.js'
import { collectMetrics, prometheusText, recordAdEventSuppressed, resetMetrics } from '../src/lib/metrics.js'

test('creative consistency enforces content and image dimensions', () => {
  assertCreativeConsistent({ type: 'sponsored-card', title: 't' })
  assertCreativeConsistent({ type: 'banner', imageUrl: '/x', imageWidth: 1, imageHeight: 1 })

  assert.throws(() => assertCreativeConsistent({ type: 'banner' }, { requireContent: true }), (error) => {
    assert.equal(error.statusCode, 422)
    assert.equal(error.code, 'validation_failed')
    assert.ok(error.fields.imageUrl)
    assert.ok(error.fields.imageWidth)
    return true
  })
  assert.throws(() => assertCreativeConsistent({ type: 'text-link' }, { requireContent: true }), /اطلاعات/)
  assert.throws(
    () => assertCreativeConsistent({ type: 'text-link', title: 't', imageUrl: '/x' }),
    (error) => error.fields.imageWidth !== undefined,
  )
})

test('backup helpers hash, name, encrypt, retain and build postgres env', () => {
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(backupBaseName('My DB!!', new Date('2026-11-18T12:00:00.000Z')), `${BACKUP_PREFIX}my-db-20261118T120000Z`)
  assert.equal(backupBaseName('', new Date('2026-11-18T12:00:00.000Z')), `${BACKUP_PREFIX}database-20261118T120000Z`)
  assert.equal(backupBaseName('---', new Date('2026-11-18T12:00:00.000Z')), `${BACKUP_PREFIX}database-20261118T120000Z`)

  const encrypted = encryptBuffer(Buffer.from('payload'), 'sixteen-chars-ok!')
  assert.equal(encrypted.cipher, 'aes-256-gcm')
  assert.equal(decryptBuffer(encrypted, 'sixteen-chars-ok!').toString(), 'payload')
  assert.throws(() => encryptBuffer(Buffer.from('x'), 'short'), /حداقل/)
  assert.throws(() => decryptBuffer({ cipher: 'nope' }, 'sixteen-chars-ok!'), /الگوریتم/)
  assert.throws(() => decryptBuffer(encrypted, 'short'), /حداقل/)
  assert.throws(() => decryptBuffer({ ...encrypted, tag: Buffer.alloc(16).toString('base64') }, 'sixteen-chars-ok!'), /authenticate|Unsupported|bad decrypt/i)

  const entries = [
    { base: 'a', mtimeMs: 1 },
    { base: 'b', mtimeMs: 5 },
    { base: 'c', mtimeMs: 10 },
    { base: 'd', mtimeMs: 100 },
  ]
  assert.deepEqual(selectExpiredBackups(entries, { retentionDays: 0, minKeep: 2, now: 6 }), ['b', 'a'])
  assert.throws(() => selectExpiredBackups(entries, { retentionDays: -1 }), /retentionDays/)

  const env = postgresEnv('postgres://us%40er:p%40ss@db.example.test:55432/my%20db?sslmode=require', {
    PATH: '/usr/bin',
    SECRET_KEY: 'must-not-leak',
  })
  assert.deepEqual(env, {
    PATH: '/usr/bin',
    PGDATABASE: 'my db',
    PGHOST: 'db.example.test',
    PGPORT: '55432',
    PGUSER: 'us@er',
    PGPASSWORD: 'p@ss',
    PGSSLMODE: 'require',
  })
  const bare = postgresEnv('postgres:///db', {})
  assert.equal(bare.PGDATABASE, 'db')
  assert.equal(bare.PGHOST, undefined)
})

test('rate limit identity normalizes IPv4/IPv6 and hashes the key', () => {
  assert.equal(normalizeAddressForRateLimit(''), 'unknown')
  assert.equal(normalizeAddressForRateLimit(' 127.0.0.1 '), '127.0.0.1')
  assert.equal(normalizeAddressForRateLimit('::ffff:192.168.1.5'), '192.168.1.5')
  assert.equal(normalizeAddressForRateLimit('2001:db8:abcd:1234:5678:9abc:def0:1111'), '2001:db8:abcd:1234:0:0:0:0')
  assert.equal(
    normalizeAddressForRateLimit('2001:db8:abcd:1234:5678:9abc:def0:1111', { prefixBits: 48 }),
    '2001:db8:abcd:0:0:0:0:0',
  )
  assert.equal(normalizeAddressForRateLimit('::1', { prefixBits: -5 }), '0:0:0:0:0:0:0:0')
  assert.equal(normalizeAddressForRateLimit('::1', { prefixBits: 999 }), '0:0:0:0:0:0:0:1')
  assert.equal(normalizeAddressForRateLimit('not:an:ip', { prefixBits: 64 }), 'not:an:ip')

  assert.deepEqual(ipv6Hextets('::1'), [0, 0, 0, 0, 0, 0, 0, 1])
  assert.deepEqual(ipv6Hextets('::ffff:1.2.3.4'), [0, 0, 0, 0, 0, 0xffff, 0x0102, 0x0304])
  assert.equal(ipv6Hextets('1.2.3.4'), null)
  assert.equal(ipv6Hextets('1:2:3'), null)
  assert.equal(ipv6Hextets('1:2:3:4:5:6:7:8:9'), null)
  assert.equal(ipv6Hextets('::1.2.3.4:5'), null)
  assert.equal(ipv6Hextets('::1.2.3'), null)
  assert.equal(ipv6Hextets('::1.2.3.999'), null)
  assert.equal(ipv6Hextets('xxxx::1'), null)
  assert.equal(ipv6Hextets('1:2:3:4:5:6:7::8'), null)

  const userKey = rateLimitKey({ authUser: { id: 5 }, ip: '1.2.3.4' })
  assert.equal(userKey, rateLimitKey({ authUser: { id: 5 }, ip: '9.9.9.9' }))
  assert.match(userKey, /^[0-9a-f]{40}$/)
  assert.equal(rateLimitKey({ ip: '1.2.3.4' }), rateLimitKey({ ip: '1.2.3.4' }))
  assert.equal(rateLimitKey({}), rateLimitKey({ ip: '' }))
})

test('secret redaction and production policy reject weak settings', () => {
  assert.equal(
    redactDatabaseUrl('postgres://user:pass@host/db'),
    'postgres://user:[redacted]@host/db',
  )
  assert.equal(redactDatabaseUrl(null), '')
  assert.equal(
    redactSecrets('Bearer abc.def token=xyz&key=1 /status/abc?x=1'),
    'Bearer [redacted] token=xyz&key=[redacted] /status/[token]?x=1',
  )
  assert.equal(maskRequestUrl('https://x.test/status/tok'), 'https://x.test/status/[token]')

  assert.deepEqual(productionConfigProblems({ isProduction: false }), [])
  assert.deepEqual(
    productionConfigProblems({ isProduction: true, databaseUrl: 'not a url' }),
    ['DATABASE_URL یک URL معتبر نیست'],
  )
  const problems = productionConfigProblems({
    isProduction: true,
    databaseUrl: 'postgres://admin:password@db/x',
    appOrigin: 'http://a',
    adminOrigin: 'http://b',
    cookieSecure: false,
  })
  assert.equal(problems.length, 4)
  assert.throws(() => assertProductionSecrets({ isProduction: true, databaseUrl: 'x' }), /تنظیمات امنیتی/)
  assert.doesNotThrow(() =>
    assertProductionSecrets({
      isProduction: true,
      databaseUrl: 'postgres://u:strong@db/x',
      appOrigin: 'https://a',
      adminOrigin: 'https://b',
      cookieSecure: true,
    }),
  )
})

test('query parsing rejects invalid filters and accepts cursor lists', () => {
  assert.equal(pickString(1), undefined)
  assert.equal(pickString('  '), undefined)
  assert.equal(pickString(' x '), 'x')
  assert.equal(isNumericId('123'), true)
  assert.equal(isNumericId('12a'), false)
  assert.equal(likeContains('50%_\\'), '%50\\%\\_\\\\%')

  const parsed = parseCursorQuery({ limit: '5', category: 'a-b', city: 'x', q: '  hello   world  ' })
  assert.deepEqual(parsed, { category: 'a-b', city: 'x', limit: 5, cursor: null, q: 'hello world' })
  assert.deepEqual(parseCursorQuery({ offset: '0' }), {
    category: undefined,
    city: undefined,
    limit: 20,
    cursor: null,
    q: null,
  })

  for (const query of [
    { offset: '2' },
    { limit: '0' },
    { limit: 'three' },
    { category: 'BAD' },
    { city: 'BAD' },
    { q: 'x' },
    { q: 'x'.repeat(65) },
  ]) {
    assert.throws(() => parseCursorQuery(query), (error) => error.statusCode === 422 && Boolean(error.fields), JSON.stringify(query))
  }
  assert.throws(() => parseCursorQuery({ cursor: 'bad cursor!' }), (error) => error.code === 'invalid_cursor')

  const schema = z.object({ a: z.string().min(1, 'required') })
  assert.deepEqual(parseQuery(schema, { a: 'x' }), { a: 'x' })
  assert.throws(() => parseQuery(schema, {}), (error) => error.code === 'invalid_query' && Boolean(error.fields.a))
  assert.throws(() => parseBody(schema, null), (error) => error.code === 'validation_failed')
  assert.deepEqual(parseBody(schema, { a: 'x' }), { a: 'x' })
  assert.equal(validationError({ issues: [{ path: [0], message: 'x' }] }).fields['0'], undefined)
})

test('password policy and schemas cover every rejection path', () => {
  assert.equal(validatePassword('').message, 'رمز عبور را وارد کنید')
  assert.equal(validatePassword(null).ok, false)
  assert.match(validatePassword('short').message, /حداقل/)
  assert.match(validatePassword('a'.repeat(129) + '1').message, /بیشتر/)
  assert.match(validatePassword(' password123').message, /فاصله/)
  assert.match(validatePassword('1234567890').message, /حرف/)
  assert.match(validatePassword('abcdefghij').message, /رقم/)
  assert.match(validatePassword('password123').message, /رایج/)
  assert.match(validatePassword('aaaaaaaaa1').message, /تنوع/)
  assert.equal(validatePassword('GoodPassw0rd!').ok, true)

  const signup = signupSchema.safeParse({
    displayName: '  Ali  ',
    email: ' A@B.CO ',
    password: 'GoodPassw0rd!',
  })
  assert.equal(signup.success, true)
  assert.equal(signup.data.displayName, 'Ali')
  assert.equal(signup.data.email, 'a@b.co')

  for (const body of [
    { displayName: 'a', email: 'a@b.co', password: 'GoodPassw0rd!' },
    { displayName: 'a'.repeat(61), email: 'a@b.co', password: 'GoodPassw0rd!' },
    { displayName: 'bad<script>', email: 'a@b.co', password: 'GoodPassw0rd!' },
    { displayName: 'Ali', email: 'bad', password: 'GoodPassw0rd!' },
    { displayName: 'Ali', email: `${'a'.repeat(250)}@b.co`, password: 'GoodPassw0rd!' },
    { displayName: 'Ali', email: 'a@b.co', password: 'short' },
  ]) {
    assert.equal(signupSchema.safeParse(body).success, false, JSON.stringify(body))
  }
  assert.equal(loginSchema.safeParse({ email: 'a@b.co', password: 'x' }).success, true)
  assert.equal(loginSchema.safeParse({ email: 'a@b.co', password: 'x'.repeat(130) }).success, false)
})

test('role and step-up guards distinguish missing, wrong-role and stale sessions', async () => {
  const roleGuard = requireRole('admin')
  await assert.rejects(() => roleGuard({ authUser: null }), (error) => error.statusCode === 401)
  await assert.rejects(() => roleGuard({ authUser: { role: 'user' } }), (error) => error.statusCode === 403)
  await assert.doesNotReject(() => roleGuard({ authUser: { role: 'admin', twoFactorEnabled: true } }))

  const stepUp = requireStepUp()
  await assert.rejects(() => stepUp({ authUser: null }), (error) => error.statusCode === 401)
  await assert.rejects(() => stepUp({ authUser: {} }), (error) => error.code === 'step_up_required')
  await assert.rejects(
    () => stepUp({ authUser: { stepUpUntil: new Date(Date.now() - 1000).toISOString() } }),
    (error) => error.code === 'step_up_required',
  )
  await assert.doesNotReject(() =>
    stepUp({ authUser: { stepUpUntil: new Date(Date.now() + 60_000).toISOString() } }),
  )
})

test('assignment converts rows and picks the least loaded with deterministic ties', () => {
  const assignee = toAssignee({ id: 2, email: 'e', display_name: 'D', role: 'admin', open_assigned: '3' }, 5)
  assert.deepEqual(assignee, {
    id: '2',
    email: 'e',
    displayName: 'D',
    role: 'admin',
    openAssigned: 3,
    capacity: 5,
    atCapacity: false,
    remaining: 2,
  })
  assert.equal(toAssignee({ id: 1, email: 'e', display_name: 'D', role: 'admin', open_assigned: 1 }, 1).atCapacity, true)
  assert.equal(toAssignee({ id: 1, email: 'e', display_name: 'D', role: 'admin', open_assigned: 9 }, 1).remaining, 0)

  assert.equal(pickLeastLoadedAssignee([]), null)
  assert.equal(pickLeastLoadedAssignee([{ id: 1, open_assigned: 5 }], 5), null)
  assert.deepEqual(pickLeastLoadedAssignee([{ id: 3, open_assigned: 2 }, { id: 1, open_assigned: 2 }, { id: 2, open_assigned: 0 }], 5), {
    id: 2,
    open_assigned: 0,
  })
  assert.deepEqual(pickLeastLoadedAssignee([{ id: 2, open_assigned: 1 }, { id: 1, open_assigned: 1 }], 5), {
    id: 1,
    open_assigned: 1,
  })
})

test('listing submission schemas and pure helpers cover optional/edge values', async () => {
  assert.equal(boundedText(2, 3, 'X').safeParse(' ab ').success, true)
  assert.equal(boundedText(2, 3, 'X').safeParse('a').success, false)
  assert.equal(boundedText(1, 3, 'X').safeParse('abcd').success, false)

  assert.equal(optionalBoundedText(3, 'X').parse(null), null)
  assert.equal(optionalBoundedText(3, 'X').parse('  '), null)
  assert.equal(optionalBoundedText(3, 'X').parse('abc'), 'abc')
  assert.equal(optionalBoundedText(3, 'X').safeParse('abcd').success, false)

  assert.equal(emailField.safeParse(' A@B.CO ').data, 'a@b.co')
  assert.equal(emailField.safeParse('bad').success, false)
  assert.equal(slugField.safeParse('a-b').data, 'a-b')
  assert.equal(slugField.safeParse('A B').success, false)
  assert.equal(optionalSlugField.parse(undefined), null)
  assert.equal(optionalSlugField.parse('  '), null)
  assert.equal(optionalSlugField.safeParse('BAD').success, false)

  assert.equal(moneyField.parse(''), null)
  assert.equal(moneyField.parse(null), null)
  assert.equal(moneyField.parse('12'), 12)
  assert.equal(moneyField.safeParse(-1).success, false)
  assert.equal(moneyField.safeParse(100_000_001).success, false)

  assert.equal(optionalHttpUrl(10, 'L').parse('  '), null)
  assert.equal(optionalHttpUrl(10, 'L').parse('https://x'), 'https://x')
  assert.equal(optionalHttpUrl(3, 'L').safeParse('https://x').success, false)
  assert.equal(optionalHttpUrl(50, 'L').safeParse('ftp://x').success, false)

  assert.equal(nullableImageUrl.parse(undefined), null)
  assert.equal(nullableImageUrl.parse(''), null)
  assert.equal(nullableImageUrl.parse('/api/media/ad-requests/123e4567-e89b-12d3-a456-426614174000.png'), '/api/media/ad-requests/123e4567-e89b-12d3-a456-426614174000.png')
  assert.equal(nullableImageUrl.safeParse('javascript:alert(1)').success, false)
  assert.equal(nullableImageUrl.safeParse(`https://x/${'a'.repeat(2050)}`).success, false)

  assert.equal(nullableDimension.parse(''), null)
  assert.equal(nullableDimension.parse('12'), 12)
  assert.equal(nullableDimension.safeParse(0).success, false)
  assert.equal(nullableDimension.safeParse(10001).success, false)
  assert.equal(nullableDimension.safeParse('x').success, false)

  assert.equal(assertImageDimensions({}), undefined)
  assert.equal(assertImageDimensions({ imageUrl: '/x', imageWidth: 1, imageHeight: 1 }), null)
  assert.equal(assertImageDimensions({ imageUrl: '/x' }).imageWidth.length > 0, true)
  assert.match(newListingSlug(), /^[a-z0-9]+-[0-9a-f]{8}$/)

  assert.equal(priceFieldErrors({ priceType: 'free', priceAmount: null }), null)
  assert.ok(priceFieldErrors({ priceType: 'free', priceAmount: 1 }).priceAmount)
  assert.ok(priceFieldErrors({ priceType: 'fixed', priceAmount: 0 }).priceAmount)
  assert.equal(priceFieldErrors({ priceType: 'fixed', priceAmount: 10 }), null)

  const receipt = listingReceipt(
    { id: 1, slug: 's', status: 'pending', created_at: '2026-01-01T00:00:00.000Z', public_token: 't' },
    { kind: 'job', duplicate: true },
  )
  assert.match(receipt.message, /شبیه آگهی قبلی/)
  assert.equal(receipt.id, '1')
  assert.match(
    listingReceipt(
      { id: 2, slug: 's', status: 'pending', created_at: '2026-01-01T00:00:00.000Z', public_token: 't' },
      { kind: 'classified', duplicate: false },
    ).message,
    /ثبت شد/,
  )
  assert.equal(await findDuplicate({ query: async () => ({ rows: [] }), table: 'nope', email: 'e', title: 't' }).catch((error) => error.message), 'جدول پشتیبانی‌نشده برای تشخیص تکراری: nope')
})

test('account tokens reject an unknown purpose before touching the database', async () => {
  await assert.rejects(
    () => issueAccountToken({ userId: '1', purpose: 'not-a-purpose' }),
    /هدف توکن ناشناخته/,
  )
})

test('metrics export suppressed ad events and rate-limit store reports callback errors', async () => {
  resetMetrics()
  recordAdEventSuppressed({ reason: 'dedupe' })
  const snapshot = collectMetrics()
  assert.ok(snapshot.adEventsSuppressed.some((item) => item.reason === 'dedupe' && item.count === 1))
  const text = prometheusText(snapshot)
  assert.match(text, /tillsamans_ad_events_suppressed_total\{reason="dedupe"\} 1/)

  const store = Object.create(PostgresRateLimitStore.prototype)
  store.take = async () => {
    throw new Error('store down')
  }
  const error = await new Promise((resolve) => {
    store.incr('key', (value) => resolve(value), 1000, 5)
  })
  assert.equal(error.message, 'store down')
})

test('revoking an unknown session hash is a no-op', async () => {
  await revokeSession('0'.repeat(64))
  await revokeSession('')
  assert.ok(true)
})
