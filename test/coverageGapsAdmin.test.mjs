import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closePool, query } from '../src/db/pool.js'
import { totpFor } from '../src/lib/twoFactor.js'

// شاخه‌های باقی‌ماندهٔ مسیرهای ادمین/احراز هویت. رقابت‌های «ردیف بین خواندن و
// نوشتن ناپدید می‌شود» با تریگر موقت پایگاه داده (RETURN NULL) و وضعیت‌های
// غیرممکن نشست با هوک preHandler آزمون شبیه‌سازی می‌شوند؛ کد src دست نمی‌خورد.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `covgap-admin-${runId}@example.test`
const USER_EMAIL = `covgap-user-${runId}@example.test`
const TFA_EMAIL = `covgap-2fa-${runId}@example.test`
const PASSWORD = 'CovGapPass12345'
const IP = '203.0.113.201'

let app
let adminCookie
let userCookie
let tfaCookie
let tmpDir
const created = { placements: [], advertisers: [], businesses: [] }

async function signup(email, role) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: IP,
    payload: { displayName: `CovGap ${role}`, email, password: PASSWORD },
  })
  assert.equal(response.statusCode, 201, response.body)
  if (role !== 'user') await query('UPDATE users SET role = $1 WHERE email = $2', [role, email])
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, cookie = adminCookie, headers = {}, rawEmpty = false } = {}) {
  const response = await app.inject({
    method,
    url,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    remoteAddress: IP,
    payload: body !== undefined && !rawEmpty ? JSON.stringify(body) : undefined,
  })
  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed }
}

async function grantStepUp(email) {
  await query(
    `UPDATE user_sessions SET step_up_until = now() + interval '10 minutes'
      WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
    [email],
  )
}

// تریگر موقت: عملیات روی ردیف مشخص بی‌صدا نادیده گرفته می‌شود (۰ ردیف تأثیر).
async function withSkippedRows({ table, event, condition }, fn) {
  const name = `covgap_skip_${runId}_${randomUUID().slice(0, 6)}`
  await query(`CREATE FUNCTION ${name}() RETURNS trigger AS $$ BEGIN RETURN NULL; END; $$ LANGUAGE plpgsql`)
  await query(
    `CREATE TRIGGER ${name} BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION ${name}()`,
  )
  try {
    return await fn()
  } finally {
    await query(`DROP TRIGGER ${name} ON ${table}`)
    await query(`DROP FUNCTION ${name}()`)
  }
}

before(async () => {
  app = await buildApp({ logger: false })
  // هوک آزمون: وضعیت‌هایی که با نشست واقعی ساخته نمی‌شوند (کاربر حذف‌شده، نشست بدون هش).
  app.addHook('preHandler', async (request) => {
    if (request.headers['x-cov-ghost-user'] && request.authUser) {
      request.authUser = { ...request.authUser, id: '2147483000' }
    }
    if (request.headers['x-cov-no-session-hash']) request.sessionTokenHash = null
  })
  await app.ready()
  adminCookie = await signup(ADMIN_EMAIL, 'admin')
  userCookie = await signup(USER_EMAIL, 'user')
  tfaCookie = await signup(TFA_EMAIL, 'user')
  tmpDir = await mkdtemp(path.join(tmpdir(), 'covgap-'))
})

after(async () => {
  await query('DELETE FROM companies WHERE id = ANY($1::int[])', [created.businesses])
  await query('DELETE FROM advertisers WHERE id = ANY($1::int[])', [created.advertisers])
  await query('DELETE FROM ad_placements WHERE code = ANY($1)', [created.placements])
  await query('DELETE FROM user_recovery_codes WHERE user_id IN (SELECT id FROM users WHERE email = ANY($1))', [
    [ADMIN_EMAIL, USER_EMAIL, TFA_EMAIL],
  ])
  await query('DELETE FROM users WHERE email = ANY($1)', [[ADMIN_EMAIL, USER_EMAIL, TFA_EMAIL]])
  await app.close()
  await closePool()
  await rm(tmpDir, { recursive: true, force: true })
})

// --- app.js ------------------------------------------------------------------

test('LOG_FILE routes request logs into the configured file', async () => {
  const file = path.join(tmpDir, 'app.log')
  const previous = { logFile: config.logFile, logLevel: config.logLevel }
  config.logFile = file
  config.logLevel = 'info'
  const logged = await buildApp({ logger: true })
  try {
    const response = await logged.inject({ method: 'GET', url: '/api/health/live' })
    assert.ok(response.statusCode < 500, response.body)
  } finally {
    await logged.close()
    config.logFile = previous.logFile
    config.logLevel = previous.logLevel
  }
  const contents = await readFile(file, 'utf8')
  assert.match(contents, /incoming request|request completed/)
})

// --- adminNewsReview.js: بدنهٔ خالی --------------------------------------------

test('review and ingest-key endpoints treat a missing body as empty and answer 4xx', async () => {
  const { rows } = await query(
    `INSERT INTO news_articles (slug, category_id, title, summary, body, status)
     VALUES ($1, (SELECT id FROM news_categories ORDER BY id LIMIT 1), 'x', 'x', 'x', 'pending')
     RETURNING id`,
    [`covgap-${runId}-news`],
  )
  try {
    const reject = await api('POST', `/api/admin/news/${rows[0].id}/reject`)
    assert.equal(reject.status, 422, JSON.stringify(reject.body))
    const status = await query('SELECT status FROM news_articles WHERE id = $1', [rows[0].id])
    assert.equal(status.rows[0].status, 'pending')
  } finally {
    await query('DELETE FROM news_articles WHERE id = $1', [rows[0].id])
  }

  await grantStepUp(ADMIN_EMAIL)
  const create = await api('POST', '/api/admin/ingest-clients')
  assert.equal(create.status, 422, JSON.stringify(create.body))

  const patch = await api('PATCH', '/api/admin/ingest-clients/999999999')
  // بدنهٔ خالی معتبر است (همه فیلدها اختیاری)؛ پس به بررسی وجود می‌رسد.
  assert.equal(patch.status, 404, JSON.stringify(patch.body))
})

// --- admin.js ------------------------------------------------------------------

test('placement patch answers 404 when the row vanishes between read and update', async () => {
  const code = `covgap-pl-${runId}`
  const { rows } = await query(
    `INSERT INTO ad_placements (code, label_fa, max_items, allowed_types, is_active)
     VALUES ($1, 'جایگاه رقابت', 3, ARRAY['text_link']::creative_type[], true) RETURNING id`,
    [code],
  )
  created.placements.push(code)
  await grantStepUp(ADMIN_EMAIL)

  const result = await withSkippedRows(
    { table: 'ad_placements', event: 'UPDATE', condition: `OLD.id = ${rows[0].id}` },
    () => api('PATCH', `/api/admin/placements/${code}`, { body: { maxItems: 4 } }),
  )
  assert.equal(result.status, 404, JSON.stringify(result.body))
  assert.equal(result.body.code, 'not_found')
  const after = await query('SELECT max_items FROM ad_placements WHERE id = $1', [rows[0].id])
  assert.equal(after.rows[0].max_items, 3)
})

test('advertiser patch answers 404 when the row vanishes between read and update', async () => {
  const { rows } = await query(
    `INSERT INTO advertisers (name) VALUES ($1) RETURNING id`,
    [`CovGap advertiser ${runId}`],
  )
  created.advertisers.push(rows[0].id)
  await grantStepUp(ADMIN_EMAIL)

  const result = await withSkippedRows(
    { table: 'advertisers', event: 'UPDATE', condition: `OLD.id = ${rows[0].id}` },
    () => api('PATCH', `/api/admin/advertisers/${rows[0].id}`, { body: { name: 'renamed' } }),
  )
  assert.equal(result.status, 404, JSON.stringify(result.body))
  assert.equal(result.body.code, 'not_found')
  const after = await query('SELECT name FROM advertisers WHERE id = $1', [rows[0].id])
  assert.equal(after.rows[0].name, `CovGap advertiser ${runId}`)
})

test('business unpublish is audited as business.unpublish and delete answers 404 on a lost race', async () => {
  const category = (await query('SELECT id FROM business_categories WHERE is_active ORDER BY sort_order, id LIMIT 1'))
    .rows[0].id
  const location = (await query('SELECT id FROM locations WHERE is_active ORDER BY id LIMIT 1')).rows[0].id
  await grantStepUp(ADMIN_EMAIL)
  const made = await api('POST', '/api/admin/businesses', {
    body: {
      name: `CovGap biz ${runId}`,
      slug: '',
      categoryId: String(category),
      cityId: String(location),
      tagline: 'x',
      description: 'y',
      contactEmail: `covgap-biz-${runId}@example.test`,
      contactPhone: '+46 8 123 456',
      websiteUrl: 'https://example.test/covgap',
      logoUrl: null,
      isPublished: true,
    },
  })
  assert.equal(made.status, 201, JSON.stringify(made.body))
  const id = made.body.id
  created.businesses.push(Number(id))

  const unpublished = await api('PATCH', `/api/admin/businesses/${id}/publish`, { body: { isPublished: false } })
  assert.equal(unpublished.status, 200, JSON.stringify(unpublished.body))
  assert.equal(unpublished.body.isPublished, false)
  const audit = await query(
    `SELECT count(*)::int AS n FROM admin_audit_log WHERE action = 'business.unpublish' AND entity_id = $1`,
    [String(id)],
  )
  assert.equal(audit.rows[0].n, 1)

  const lost = await withSkippedRows(
    { table: 'companies', event: 'DELETE', condition: `OLD.id = ${id}` },
    () => api('DELETE', `/api/admin/businesses/${id}`),
  )
  assert.equal(lost.status, 404, JSON.stringify(lost.body))
  assert.equal((await query('SELECT 1 FROM companies WHERE id = $1', [id])).rowCount, 1)
})

// --- auth.js -------------------------------------------------------------------

test('logout without a session is rejected with 401', async () => {
  const response = await api('POST', '/api/auth/logout', { cookie: null })
  assert.equal(response.status, 401, JSON.stringify(response.body))
  assert.equal(response.body.code, 'unauthorized')
})

test('2fa setup answers 404 when the account row is gone', async () => {
  const response = await api('POST', '/api/auth/2fa/setup', {
    cookie: userCookie,
    headers: { 'x-cov-ghost-user': '1' },
  })
  assert.equal(response.status, 404, JSON.stringify(response.body))
  assert.equal(response.body.code, 'not_found')
})

test('step-up rejects an authenticated request that carries no session hash', async () => {
  const response = await api('POST', '/api/auth/step-up', {
    cookie: userCookie,
    headers: { 'x-cov-no-session-hash': '1' },
    body: { password: PASSWORD, code: '123456' },
  })
  assert.equal(response.status, 401, JSON.stringify(response.body))
  assert.equal(response.body.message, 'نشست معتبر نیست')
  assert.equal(response.body.code, 'unauthorized')
})

test('2fa disable asks to enable two-factor first when no secret exists', async () => {
  const response = await api('POST', '/api/auth/2fa/disable', {
    cookie: userCookie,
    body: { password: PASSWORD, code: '123456' },
  })
  assert.equal(response.status, 409, JSON.stringify(response.body))
  assert.equal(response.body.code, 'setup_required')
})

test('2fa verify refuses a valid code when the challenge was consumed by a concurrent request', async () => {
  const setup = await api('POST', '/api/auth/2fa/setup', { cookie: tfaCookie })
  assert.equal(setup.status, 200, JSON.stringify(setup.body))
  const secret = setup.body.secret
  const enable = await api('POST', '/api/auth/2fa/enable', {
    cookie: tfaCookie,
    body: { code: totpFor(secret, TFA_EMAIL).generate() },
  })
  assert.equal(enable.status, 200, JSON.stringify(enable.body))

  const login = await api('POST', '/api/auth/login', { cookie: null, body: { email: TFA_EMAIL, password: PASSWORD } })
  assert.equal(login.status, 202, JSON.stringify(login.body))

  const userId = (await query('SELECT id FROM users WHERE email = $1', [TFA_EMAIL])).rows[0].id
  // فقط مصرف‌کردن چالش بی‌اثر می‌شود؛ مثل رقیبی که لحظه‌ای زودتر آن را مصرف کرده.
  const verified = await withSkippedRows(
    {
      table: 'two_factor_challenges',
      event: 'UPDATE',
      condition: `OLD.user_id = ${userId} AND OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL`,
    },
    () =>
      api('POST', '/api/auth/2fa/verify', {
        cookie: null,
        body: {
          challengeToken: login.body.challengeToken,
          // کد TOTP همین گام قبلاً در enable مصرف شد؛ کد بازیابی نیز مسیر معتبر است.
          code: setup.body.recoveryCodes[0],
        },
      }),
  )
  assert.equal(verified.status, 401, JSON.stringify(verified.body))
  assert.equal(verified.body.code, 'invalid_challenge')
})
