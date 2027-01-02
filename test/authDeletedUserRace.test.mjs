import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { totpFor } from '../src/lib/twoFactor.js'

// مسابقهٔ واقعی «حذف حساب/نشست بین احراز و کوئری مسیر»: تریگر دیتابیس روی
// به‌روزرسانی last_used_at نشست، همان لحظهٔ داخل درخواست، ردیف را حذف می‌کند.
// این همان حالتی است که گاردهای `if (!user)` و نوشتن پنجرهٔ step-up برایش هستند.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const PASSWORD = 'RacePass12345'
const EMAILS = {
  resend: `race-resend-${runId}@example.test`,
  disable: `race-disable-${runId}@example.test`,
  stepUp: `race-stepup-${runId}@example.test`,
  session: `race-session-${runId}@example.test`,
}

let app
const cookies = {}
const secrets = {}

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, cookie, headers = {} } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    remoteAddress: '203.0.113.240',
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })
  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed, headers: response.headers }
}

async function signup(email, extra = {}) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.241',
    payload: { displayName: `Race ${runId}`, email, password: PASSWORD, ...extra },
  })
  assert.equal(response.statusCode, 201, response.body)
  const cookie = cookieOf(response)
  const { rows } = await query('SELECT id FROM users WHERE email = $1', [email])
  return { id: rows[0].id, cookie }
}

async function enableTwoFactor(email, cookie) {
  const setup = await api('POST', '/api/auth/2fa/setup', { cookie })
  assert.equal(setup.status, 200, JSON.stringify(setup.body))
  secrets[email] = setup.body.secret
  const enabled = await api('POST', '/api/auth/2fa/enable', {
    cookie,
    body: { code: totpFor(setup.body.secret, email).generate({ timestamp: Date.now() - 30_000 }) },
  })
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body))
  return enabled.headers?.['set-cookie'] ? cookieOf(enabled) : cookie
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()

  for (const [key, email] of Object.entries(EMAILS)) {
    const user = await signup(email)
    cookies[key] = user.cookie
  }
  cookies.disable = await enableTwoFactor(EMAILS.disable, cookies.disable)
  cookies.stepUp = await enableTwoFactor(EMAILS.stepUp, cookies.stepUp)

  await query(`
    CREATE OR REPLACE FUNCTION test_race_delete_user() RETURNS trigger AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND email LIKE 'race-%') THEN
        DELETE FROM users WHERE id = NEW.user_id;
      END IF;
      RETURN NULL;
    END $$ LANGUAGE plpgsql
  `)
  await query(`
    CREATE OR REPLACE FUNCTION test_race_delete_session() RETURNS trigger AS $$
    BEGIN
      DELETE FROM user_sessions WHERE id = NEW.id;
      RETURN NULL;
    END $$ LANGUAGE plpgsql
  `)
})

after(async () => {
  await query('DROP TRIGGER IF EXISTS test_race_user ON user_sessions')
  await query('DROP TRIGGER IF EXISTS test_race_session ON user_sessions')
  await query('DROP FUNCTION IF EXISTS test_race_delete_user()')
  await query('DROP FUNCTION IF EXISTS test_race_delete_session()')
  await query("DELETE FROM users WHERE email LIKE $1", [`race-%-${runId}@example.test`])
  await app?.close()
  await closePool()
})

async function armUserDeletion() {
  await query('DROP TRIGGER IF EXISTS test_race_session ON user_sessions')
  await query('DROP TRIGGER IF EXISTS test_race_user ON user_sessions')
  await query(
    'CREATE TRIGGER test_race_user AFTER UPDATE OF last_used_at ON user_sessions FOR EACH ROW WHEN (NEW.last_used_at > OLD.last_used_at) EXECUTE FUNCTION test_race_delete_user()',
  )
}

test('a user deleted mid-request turns resend-verification into 401', async () => {
  await armUserDeletion()
  await query(
    'UPDATE user_sessions SET last_used_at = now() - interval \'3 hours\' WHERE user_id = (SELECT id FROM users WHERE email = $1)',
    [EMAILS.resend],
  )
  const response = await api('POST', '/api/auth/resend-verification', { cookie: cookies.resend })
  assert.equal(response.status, 401, JSON.stringify(response.body))
  assert.equal(response.body.code, 'unauthorized')
})

test('a user deleted mid-request turns 2fa disable into 401', async () => {
  await armUserDeletion()
  await query(
    'UPDATE user_sessions SET last_used_at = now() - interval \'3 hours\' WHERE user_id = (SELECT id FROM users WHERE email = $1)',
    [EMAILS.disable],
  )
  const response = await api('POST', '/api/auth/2fa/disable', {
    cookie: cookies.disable,
    body: { password: PASSWORD, code: totpFor(secrets[EMAILS.disable], EMAILS.disable).generate() },
  })
  assert.equal(response.status, 401, JSON.stringify(response.body))
  assert.equal(response.body.code, 'unauthorized')
})

test('a user deleted mid-request turns step-up into 401', async () => {
  await armUserDeletion()
  await query(
    'UPDATE user_sessions SET last_used_at = now() - interval \'3 hours\' WHERE user_id = (SELECT id FROM users WHERE email = $1)',
    [EMAILS.stepUp],
  )
  const response = await api('POST', '/api/auth/step-up', {
    cookie: cookies.stepUp,
    body: { password: PASSWORD, code: totpFor(secrets[EMAILS.stepUp], EMAILS.stepUp).generate() },
  })
  assert.equal(response.status, 401, JSON.stringify(response.body))
  assert.equal(response.body.code, 'unauthorized')
})

test('a session lost before the step-up write answers 401 instead of pretending success', async () => {
  await query('DROP TRIGGER IF EXISTS test_race_user ON user_sessions')
  await query('DROP TRIGGER IF EXISTS test_race_session ON user_sessions')

  const setup = await api('POST', '/api/auth/2fa/setup', { cookie: cookies.session })
  assert.equal(setup.status, 200, JSON.stringify(setup.body))
  secrets[EMAILS.session] = setup.body.secret
  const enabled = await api('POST', '/api/auth/2fa/enable', {
    cookie: cookies.session,
    body: { code: totpFor(setup.body.secret, EMAILS.session).generate({ timestamp: Date.now() - 30_000 }) },
  })
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body))
  cookies.session = enabled.headers?.['set-cookie'] ? cookieOf(enabled) : cookies.session

  // حالا تریگر را مسلح می‌کنیم: نشست در همین درخواست step-up از بین می‌رود.
  await query(
    'CREATE TRIGGER test_race_session AFTER UPDATE OF last_used_at ON user_sessions FOR EACH ROW WHEN (NEW.last_used_at > OLD.last_used_at) EXECUTE FUNCTION test_race_delete_session()',
  )
  await query(
    'UPDATE user_sessions SET last_used_at = now() - interval \'3 hours\' WHERE user_id = (SELECT id FROM users WHERE email = $1)',
    [EMAILS.session],
  )

  const response = await api('POST', '/api/auth/step-up', {
    cookie: cookies.session,
    body: {
      password: PASSWORD,
      code: totpFor(secrets[EMAILS.session], EMAILS.session).generate(),
    },
  })
  assert.equal(response.status, 401, JSON.stringify(response.body))
  assert.equal(response.body.code, 'unauthorized')

  const sessions = await query(
    'SELECT count(*)::int AS n FROM user_sessions WHERE user_id = (SELECT id FROM users WHERE email = $1) AND revoked_at IS NULL',
    [EMAILS.session],
  )
  assert.equal(sessions.rows[0].n, 0, 'the racing session must really be gone')
})

test('a wrong 2FA code reports the remaining attempts', async () => {
  const user = await signup(`race-code-${runId}@example.test`)
  await enableTwoFactor(`race-code-${runId}@example.test`, user.cookie)

  const login = await api('POST', '/api/auth/login', {
    body: { email: `race-code-${runId}@example.test`, password: PASSWORD },
  })
  assert.equal(login.status, 202, JSON.stringify(login.body))
  assert.ok(login.body.challengeToken)

  const wrong = await api('POST', '/api/auth/2fa/verify', {
    body: { challengeToken: login.body.challengeToken, code: '000000' },
  })
  assert.equal(wrong.status, 401, JSON.stringify(wrong.body))
  assert.equal(wrong.body.fields?.attemptsLeft, '4')
})
