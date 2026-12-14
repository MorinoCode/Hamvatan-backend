import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import Fastify from 'fastify'
import { assertAdminScope, canAccessAdminRoute, normalizeAdminRoute } from '../src/lib/adminPolicy.js'
import { loginThrottleKey, lockMinutesFor, registerLoginFailure } from '../src/lib/loginThrottle.js'
import { normalizeSearchTerm, listSearchGaps } from '../src/lib/searchStats.js'
import {
  createConcurrencyLimiter,
  createTtlCache,
  withReportTransaction,
  ReportTimeoutError,
  ReportBusyError,
} from '../src/lib/reportGuard.js'
import { PostgresRateLimitStore } from '../src/lib/rateLimitStore.js'
import { query } from '../src/db/pool.js'
import { ensureVariant } from '../src/lib/imageVariants.js'
import { issueSession, normalizeIp } from '../src/lib/session.js'
import { addConditionalGetHook, matchesIfNoneMatch } from '../src/lib/conditionalGet.js'

// بازمانده‌های رفتارهای مرزی در ابزارهای مدیریت/گزارش: محدودیت صف، کش،
// محافظ نقش‌ها، برچسب نرخ و قلاب ETag.

test('admin route scopes normalize prefixes and tolerate missing method/url', () => {
  assert.equal(normalizeAdminRoute('/api/content-reports'), '/content-reports')
  assert.equal(normalizeAdminRoute('/admin'), '')
  assert.equal(normalizeAdminRoute(undefined), '')

  // بدون method، GET در نظر گرفته می‌شود.
  assert.equal(canAccessAdminRoute({ role: 'moderator', url: '/api/content-reports' }), true)
  assert.equal(canAccessAdminRoute({ role: 'finance', url: '/api/stats' }), true)
  assert.equal(canAccessAdminRoute({ role: 'finance', url: '/api/users' }), false)
  assert.equal(canAccessAdminRoute({ role: 'user', url: '/api/stats' }), false)

  // الگوی مسیر از request.url استفاده می‌شود اگر routeOptions نباشد.
  assert.doesNotThrow(() =>
    assertAdminScope({
      authUser: { role: 'moderator' },
      method: 'GET',
      url: '/admin/content-reports',
    }),
  )

  assert.throws(
    () =>
      assertAdminScope({
        authUser: { role: 'moderator' },
        method: 'DELETE',
        url: '/admin/users/1',
      }),
    /اجازه این عملیات/,
  )
})

test('login throttle hashes empty emails and falls back to one failure', async () => {
  assert.equal(loginThrottleKey(null).length, 64)
  assert.equal(lockMinutesFor({ failures: 0, baseMinutes: 5, maxMinutes: 30 }), 0)

  // پس از عبور از آستانه، کوئری قفل ردیفی برنمی‌گرداند و lockedUntil تهی می‌ماند.
  let call = 0
  const above = await registerLoginFailure({
    email: 'lock@example.test',
    maxFailedLogins: 5,
    baseMinutes: 5,
    maxMinutes: 30,
    runQuery: async () => {
      call += 1
      return call === 1 ? { rows: [{ failures: 6 }] } : { rows: [] }
    },
  })
  assert.equal(above.failures, 6)
  assert.equal(above.lockedUntil, null)

  const noRows = await registerLoginFailure({
    email: 'nobody@example.test',
    runQuery: async () => ({ rows: [] }),
  })
  assert.equal(noRows.failures, 1)
  assert.equal(noRows.lockedUntil, null)
})

test('search stats normalizes empty terms and clamps windows', async () => {
  assert.equal(normalizeSearchTerm(undefined), '')
  assert.equal(normalizeSearchTerm('  Volvo   XC60 '), 'volvo xc60')

  const gaps = await listSearchGaps({ days: -3, limit: 0, scope: 'nope' })
  assert.equal(gaps.days, 1)
  assert.equal(gaps.scope, null)
  assert.ok(Array.isArray(gaps.items))
})

test('concurrency limiter times out queued work and frees the slot', async () => {
  const limiter = createConcurrencyLimiter({ max: 1, queueTimeoutMs: 20 })

  let release
  const first = limiter.run(
    () =>
      new Promise((resolve) => {
        release = resolve
      }),
  )
  const queued = limiter.run(async () => 'late')
  await assert.rejects(queued, ReportBusyError)
  release('first')
  assert.equal(await first, 'first')
  assert.equal(await limiter.run(async () => 'second'), 'second')
})

test('ttl cache expires entries and trims overflow', () => {
  let clock = 0
  const cache = createTtlCache({ ttlMs: 10, maxEntries: 2, now: () => clock })
  cache.set('a', 1)
  cache.set('b', 2)
  assert.equal(cache.get('a'), 1)
  cache.set('c', 3)
  assert.equal(cache.get('b'), 2)
  clock = 11
  assert.equal(cache.get('a'), undefined)
  assert.equal(cache.get('c'), undefined)
})

test('report transactions map query cancellation to a timeout and roll back', async () => {
  const statements = []
  const client = {
    query: async (sql) => {
      statements.push(sql)
      if (sql === 'BOOM') throw Object.assign(new Error('cancel'), { code: '57014' })
      return { rows: [] }
    },
    release() {},
  }

  await assert.rejects(
    withReportTransaction({ connect: async () => client, statementTimeoutMs: 1000 }, () =>
      client.query('BOOM'),
    ),
    ReportTimeoutError,
  )
  assert.ok(statements.includes('ROLLBACK'))

  // خطای COMMIT باید مثل خطای کوئری، تراکنش را ببندد و اتصال را آزاد کند.
  const commitClient = {
    query: async (sql) => {
      statements.push(sql)
      if (sql === 'COMMIT') throw Object.assign(new Error('commit failed'), { code: 'XX000' })
      return { rows: [] }
    },
    release() {},
  }
  await assert.rejects(
    withReportTransaction({ connect: async () => commitClient, statementTimeoutMs: 1000 }, async () => 'ok'),
    /commit failed/,
  )

  const ok = await withReportTransaction(
    { connect: async () => client, statementTimeoutMs: 1000 },
    async () => 'done',
  )
  assert.equal(ok, 'done')
})

test('rate limit store reserves a full chunk when max is unusable', async () => {
  const store = new PostgresRateLimitStore({
    chunkSize: 4,
    runQuery: async () => ({ rows: [{ hits: 4, ttl: 60_000 }] }),
  })

  const first = await new Promise((resolve, reject) =>
    store.incr('bucket', (error, value) => (error ? reject(error) : resolve(value)), 60_000, 0),
  )
  assert.equal(first.current, 1)

  const second = await new Promise((resolve, reject) =>
    store.incr('bucket', (error, value) => (error ? reject(error) : resolve(value)), 60_000, 10),
  )
  assert.equal(second.current, 2)
})

test('variant generation rejects a source with unknown dimensions', async () => {
  await assert.rejects(
    ensureVariant('missing.png', 640, 'webp', { naturalWidth: 0 }),
    /source image not readable/,
  )
  await assert.rejects(
    ensureVariant('missing.png', 640, 'gif', { naturalWidth: 800 }),
    /unsupported variant format/,
  )
})

test('session ip normalization drops unusable values', () => {
  assert.equal(normalizeIp(''), null)
  assert.equal(normalizeIp('not-an-ip'), null)
  assert.equal(normalizeIp('::ffff:203.0.113.4'), '203.0.113.4')
})

test('a session issued without ip or user agent still returns a token', async () => {
  const { rows } = await query(
    `INSERT INTO users (email, display_name, password_hash)
     VALUES ($1, 'Session User', 'scrypt$1$1$1$abc$def')
     RETURNING id`,
    [`session-${randomUUID().slice(0, 8)}@example.test`],
  )
  try {
    const session = await issueSession({ userId: String(rows[0].id), ip: null, userAgent: null })
    assert.equal(typeof session.token, 'string')
    assert.ok(session.token.length > 20)
  } finally {
    await query('DELETE FROM user_sessions WHERE user_id = $1', [rows[0].id])
    await query('DELETE FROM users WHERE id = $1', [rows[0].id])
  }
})

test('conditional get hook supports etag matches, HEAD and missing etags', async () => {
  const app = Fastify()
  addConditionalGetHook(app)
  app.get('/plain', async () => 'plain')
  app.get('/cached', async () => 'cached-body')
  app.get('/private', async (request, reply) => {
    request.authUser = { role: 'user' }
    reply.header('cache-control', 'private')
    return 'secret'
  })
  app.get('/streamed', async (request, reply) => {
    reply.header('cache-control', 'no-store')
    return 'never cached'
  })
  app.get('/array-cache', async (request, reply) => {
    // هدر می‌تواند آرایه‌ای باشد؛ مقدار باید join و lowercase شود.
    reply.header('cache-control', ['public', 'max-age=60'])
    return 'array cached'
  })

  assert.equal(matchesIfNoneMatch('*', '"x"'), true)
  assert.equal(matchesIfNoneMatch(undefined, '"x"'), false)
  assert.equal(matchesIfNoneMatch(['W/"x"'], '"x"'), true)

  const plain = await app.inject({ method: 'GET', url: '/plain' })
  assert.equal(plain.statusCode, 200)
  assert.match(plain.headers.etag, /^"?W?\//)

  const privateBody = await app.inject({ method: 'GET', url: '/private' })
  assert.equal(privateBody.headers.etag, undefined)

  const streamed = await app.inject({ method: 'GET', url: '/streamed' })
  assert.equal(streamed.headers.etag, undefined)

  const arrayCached = await app.inject({ method: 'GET', url: '/array-cache' })
  assert.equal(arrayCached.statusCode, 200)
  assert.ok(arrayCached.headers.etag)

  const cached = await app.inject({ method: 'GET', url: '/cached' })
  assert.equal(cached.statusCode, 200)
  const etag = cached.headers.etag

  const revalidated = await app.inject({
    method: 'GET',
    url: '/cached',
    headers: { 'if-none-match': etag },
  })
  assert.equal(revalidated.statusCode, 304)

  // HEAD با همان ETag هم ۳۰۴ می‌شود و بدنه ندارد.
  const head = await app.inject({
    method: 'HEAD',
    url: '/plain',
    headers: { 'if-none-match': plain.headers.etag },
  })
  assert.equal(head.statusCode, 304)
  assert.equal(head.body, '')

  await app.close()
})
