import assert from 'node:assert/strict'
import { randomBytes, scryptSync } from 'node:crypto'
import test, { after } from 'node:test'
import { closePool } from '../src/db/pool.js'
import {
  addConditionalGetHook,
  etagFor,
  matchesIfNoneMatch,
} from '../src/lib/conditionalGet.js'
import { csvCell } from '../src/lib/csv.js'
import { decodeCursor, decodeScoredCursor, encodeCursor, encodeScoredCursor } from '../src/lib/cursor.js'
import {
  countTotal,
  cursorTimestamp,
  keysetResponse,
  listResponse,
  NULL_PUBLISHED_AT,
  publishedAtCursor,
  scoredCursor,
} from '../src/lib/paginatedList.js'
import { hashPassword, SCRYPT_PARAMS, verifyPassword } from '../src/lib/password.js'
import {
  creativeTypeSlug,
  CREATIVE_TYPE_LABELS,
  parseAllowedTypes,
  placementAccepts,
  placementFormatError,
} from '../src/lib/placements.js'
import {
  normalizeEmail,
  sanitizeDisplayName,
  sanitizeHttpUrl,
  sanitizePlainText,
  stripControlChars,
} from '../src/lib/sanitize.js'
import { buildSearch, relevanceScore } from '../src/lib/search.js'
import { parseTrustProxy, trustsForwardedFor } from '../src/lib/trustProxy.js'

after(async () => {
  await closePool()
})

test('conditional GET matches weak tags and star, and ignores absent headers', () => {
  const etag = etagFor('body')
  assert.match(etag, /^W\/"[A-Za-z0-9_-]+"$/)
  assert.equal(matchesIfNoneMatch(undefined, etag), false)
  assert.equal(matchesIfNoneMatch('', etag), false)
  assert.equal(matchesIfNoneMatch('*', etag), true)
  assert.equal(matchesIfNoneMatch(etag.slice(2), etag), true)
  assert.equal(matchesIfNoneMatch(`W/${etag.slice(2)}`, etag), true)
  assert.equal(matchesIfNoneMatch(`"other", ${etag}`, etag), true)
  assert.equal(matchesIfNoneMatch('"other",,', etag), false)
  assert.equal(typeof addConditionalGetHook, 'function')
})

test('CSV cells quote embedded quotes and neutralize formulas', () => {
  assert.equal(csvCell('plain'), '"plain"')
  assert.equal(csvCell('a"b'), '"a""b"')
  assert.equal(csvCell('=1+1'), '"\'=1+1"')
  assert.equal(csvCell('+1'), '"\'+1"')
  assert.equal(csvCell('-1'), '"\'-1"')
  assert.equal(csvCell('@x'), '"\'@x"')
  assert.equal(csvCell('\tx'), '"\'\tx"')
  assert.equal(csvCell('\rx'), '"\'\rx"')
  assert.equal(csvCell(null), '""')
})

test('sanitizers remove control/invisible characters and normalize whitespace', () => {
  assert.equal(stripControlChars('a\u0000b\u001fc'), 'abc')
  assert.equal(stripControlChars(123), '')

  assert.equal(normalizeEmail(' Test\u200B@Example.COM '), 'test@example.com')
  assert.equal(normalizeEmail(null), '')
  assert.equal(sanitizeDisplayName('  a\t b\u00A0c  '), 'a b c')
  assert.equal(sanitizeDisplayName(null), '')
  assert.equal(sanitizePlainText(' a\u2028b '), 'a\u2028b'.replace('\u2028', ''))
  assert.equal(sanitizePlainText(undefined), '')
  assert.equal(sanitizeHttpUrl(' https://exa mple.test/a '), 'https://example.test/a')
})

test('search builds a bounded prefix tsquery and a relevance expression', () => {
  assert.deepEqual(buildSearch(''), { tsquery: null, raw: '', like: '%%' })
  const search = buildSearch('سلام دنیا 123')
  assert.equal(search.tsquery, 'سلام & دنیا & 123:*')
  assert.equal(search.raw, 'سلام دنیا 123')

  const many = buildSearch('a b c d e f g h i j')
  assert.equal(many.tsquery.split(' & ').length, 8)
  assert.match(many.tsquery, /h:\*$/)

  assert.match(relevanceScore({ vector: 'v', title: 't', tsIndex: 1, rawIndex: 2, likeIndex: 3 }), /CASE WHEN t ILIKE \$3/)
  assert.match(relevanceScore({ vector: 'v', title: 't', tsIndex: 1, rawIndex: 2, likeIndex: 3, bonus: '+ 1' }), /\+ 1/)
})

test('TRUST_PROXY parser accepts explicit proxies and rejects unsafe or malformed values', () => {
  assert.equal(parseTrustProxy(undefined), false)
  assert.equal(parseTrustProxy('false'), false)
  assert.equal(parseTrustProxy(' off '), false)
  assert.deepEqual(parseTrustProxy('loopback'), ['loopback'])
  assert.deepEqual(parseTrustProxy('10.0.0.0/8, 192.168.10.5'), ['10.0.0.0/8', '192.168.10.5'])
  assert.deepEqual(parseTrustProxy('::1'), ['::1'])

  assert.throws(() => parseTrustProxy('true'), /TRUST_PROXY=true مجاز نیست/)
  assert.throws(() => parseTrustProxy('all', { isProduction: true }), /TRUST_PROXY=true مجاز نیست/)
  assert.throws(() => parseTrustProxy('not-an-ip'), /IP یا CIDR نیست/)
  assert.throws(() => parseTrustProxy('10.0.0.0/99'), /پیشوند/)
  assert.throws(() => parseTrustProxy('::1/129'), /پیشوند/)
  assert.throws(() => parseTrustProxy('10.0.0.0/x'), /پیشوند/)

  assert.equal(trustsForwardedFor(false), false)
  assert.equal(trustsForwardedFor(true), true)
  assert.equal(trustsForwardedFor([]), false)
  assert.equal(trustsForwardedFor(['loopback']), true)
})

test('password verification survives malformed hashes and flags old parameters', async () => {
  const hash = await hashPassword('CorrectPassword123!')
  assert.match(hash, /^scrypt\$32768\$8\$1\$/)
  assert.deepEqual(await verifyPassword('CorrectPassword123!', hash), { ok: true, needsRehash: false })
  assert.deepEqual(await verifyPassword('wrong', hash), { ok: false, needsRehash: false })

  assert.deepEqual(await verifyPassword('x', null), { ok: false, needsRehash: false })
  assert.deepEqual(await verifyPassword('x', 'a$b'), { ok: false, needsRehash: false })
  assert.deepEqual(await verifyPassword('x', 'bcrypt$1$2$3$c2FsdA==$aGFzaA=='), { ok: false, needsRehash: false })
  assert.deepEqual(await verifyPassword('x', 'scrypt$1$2$3$c2FsdA==$'), { ok: false, needsRehash: false })
  assert.deepEqual(await verifyPassword('x', 'scrypt$a$b$c$c2FsdA==$aGFzaA=='), { ok: false, needsRehash: false })

  const salt = randomBytes(16)
  const legacyDerived = scryptSync('CorrectPassword123!', salt, 64, { N: 16384, r: 8, p: 1 })
  const old = ['scrypt', 16384, 8, 1, salt.toString('base64'), legacyDerived.toString('base64')].join('$')
  const oldResult = await verifyPassword('CorrectPassword123!', old)
  assert.equal(oldResult.ok, true)
  assert.equal(oldResult.needsRehash, true)

  const invalidScrypt = 'scrypt$999999999$8$1$c2FsdA==$aGFzaA=='
  assert.deepEqual(await verifyPassword('x', invalidScrypt), { ok: false, needsRehash: false })
})

test('placement helpers map enum names and report incompatible formats', () => {
  assert.equal(creativeTypeSlug('sponsored_card'), 'sponsored-card')
  assert.equal(creativeTypeSlug('text_link'), 'text-link')
  assert.equal(creativeTypeSlug('banner'), 'banner')
  assert.equal(creativeTypeSlug('other'), 'other')

  assert.deepEqual(parseAllowedTypes(['banner']), ['banner'])
  assert.deepEqual(parseAllowedTypes('{banner,text_link}'), ['banner', 'text_link'])
  assert.deepEqual(parseAllowedTypes('{"banner", "x"}'), ['banner', 'x'])
  assert.deepEqual(parseAllowedTypes(''), [])
  assert.deepEqual(parseAllowedTypes(null), [])

  assert.equal(placementAccepts({ allowed_types: ['banner'] }, 'banner'), true)
  assert.equal(placementAccepts({ allowed_types: '{banner}' }, 'banner'), true)
  assert.equal(placementAccepts({ allowed_types: '{banner}' }, 'text-link'), false)
  assert.equal(placementAccepts({ allowed_types: ['other'] }, 'other'), true)
  assert.equal(placementAccepts(null, 'banner'), false)

  assert.equal(placementFormatError([{ allowed_types: ['banner'] }], 'banner'), null)
  assert.match(placementFormatError([{ allowed_types: ['banner'], label_fa: 'جایگاه' }], 'text-link'), /«لینک متنی»/)
  assert.match(placementFormatError([{ allowed_types: [] , code: 'x' }], 'unknown'), /«unknown»/)
  assert.equal(CREATIVE_TYPE_LABELS.banner, 'بنر تصویری')
})

test('cursor encoding round-trips and rejects every malformed shape', () => {
  const plain = encodeCursor(['2026-01-02T03:04:05.000Z', '12'])
  assert.deepEqual(decodeCursor(plain), { bucket: 0, createdAt: '2026-01-02T03:04:05.000Z', id: '12' })

  const bucketed = encodeCursor(['1', '2026-01-02T03:04:05.000Z', '12'])
  assert.deepEqual(decodeCursor(bucketed, { withBucket: true }), {
    bucket: 1,
    createdAt: '2026-01-02T03:04:05.000Z',
    id: '12',
  })

  for (const bad of [
    encodeCursor(['only-one']),
    encodeCursor(['2', '2026-01-02T03:04:05.000Z', '12']),
    encodeCursor(['x', '2026-01-02T03:04:05.000Z', '12']),
    encodeCursor(['1', 'not-a-date', '12']),
    encodeCursor(['1', '2026-01-02T03:04:05.000Z', 'abc']),
  ]) {
    assert.throws(() => decodeCursor(bad, { withBucket: true }), /نشانگر صفحه معتبر نیست/)
  }
  assert.throws(() => decodeCursor(encodeCursor(['1', '2026-01-02T03:04:05.000Z']), { withBucket: true }), /نشانگر/)

  const scored = encodeScoredCursor({ score: 1.25, createdAt: '2026-01-02T03:04:05.000Z', id: 3 })
  assert.deepEqual(decodeScoredCursor(scored), {
    score: '1.25',
    createdAt: '2026-01-02T03:04:05.000Z',
    id: '3',
  })
  for (const bad of [
    encodeCursor(['1', '2026-01-02T03:04:05.000Z']),
    encodeCursor(['x', '2026-01-02T03:04:05.000Z', '1']),
    encodeCursor(['1', 'bad', '1']),
    encodeCursor(['1', '2026-01-02T03:04:05.000Z', 'x']),
  ]) {
    assert.throws(() => decodeScoredCursor(bad), /نشانگر صفحه معتبر نیست/)
  }
})

test('keyset responses trim the look-ahead row and expose a cursor', () => {
  const rows = [{ id: 1 }, { id: 2 }, { id: 3 }]
  const page = keysetResponse(rows, { limit: 2, cursorOf: (row) => row.id })
  assert.deepEqual(page.items, [{ id: 1 }, { id: 2 }])
  assert.equal(page.hasMore, true)
  assert.equal(page.nextCursor, 2)

  const last = keysetResponse([{ id: 1 }], { limit: 2, cursorOf: (row) => row.id })
  assert.equal(last.hasMore, false)
  assert.equal(last.nextCursor, null)

  assert.equal(publishedAtCursor({ id: 1, published_at: null }), encodeCursor([NULL_PUBLISHED_AT, '1']))
  assert.equal(publishedAtCursor({ id: 1, published_at: '2026-01-02T03:04:05.000Z' }, 1), encodeCursor(['1', '2026-01-02T03:04:05.000Z', '1']))
  assert.match(scoredCursor({ id: 2, score: null, published_at: null }), /^[A-Za-z0-9_-]+$/)
  assert.equal(cursorTimestamp(NULL_PUBLISHED_AT), '-infinity')
  assert.equal(cursorTimestamp('2026-01-02T03:04:05.000Z'), '2026-01-02T03:04:05.000Z')
})

test('listResponse counts only when an empty page needs it', async () => {
  const mapped = await listResponse([{ total_count: '4', id: 1 }], {
    limit: 10,
    offset: 0,
    map: (row) => row.id,
  })
  assert.deepEqual(mapped, { items: [1], total: 4, limit: 10, offset: 0 })

  let calls = 0
  const viaCount = await listResponse([], {
    limit: 10,
    offset: 10,
    count: async () => {
      calls += 1
      return 7
    },
  })
  assert.equal(viaCount.total, 7)
  assert.equal(calls, 1)

  const empty = await listResponse([], { limit: 10, offset: 0 })
  assert.equal(empty.total, 0)
  assert.equal(empty.items.length, 0)

  const unmapped = await listResponse([{ total_count: '1', id: 9 }], { limit: 5, offset: 0 })
  assert.deepEqual(unmapped.items, [{ total_count: '1', id: 9 }])
})

test('countTotal returns a callable that reads the real database', async () => {
  const count = countTotal({ from: 'ad_placements' })
  const total = await count()
  assert.equal(typeof total, 'number')
  assert.ok(total > 0)
})
