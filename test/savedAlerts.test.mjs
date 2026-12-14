import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { renderNotification } from '../src/lib/outbox.js'
import {
  createSavedAlert,
  getSavedAlert,
  runSavedSearchAlerts,
  unsubscribeSavedAlert,
} from '../src/lib/savedAlerts.js'

// هشدار جست‌وجو: ثبت بدون حساب، توکن فقط در ایمیل، تطبیق آگهی تازه و لغو.
// ردیف‌های آزمون با marker یکتا ساخته و در پایان همان اجرا پاک می‌شوند.

const runId = randomUUID().slice(0, 8)
const EMAIL = `alert-${runId}@example.test`
const MARKET = `alertmark${runId}`
const ORIGIN = 'http://localhost:5173'
const TOKEN = '11111111-1111-1111-1111-111111111111'
const silent = { info() {}, warn() {} }

let app
let jobId
let classifiedId
let alertToken
const CLASSIFIED_EMAIL = `alert-cls-${runId}@example.test`

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await query('DELETE FROM notification_outbox WHERE recipient = $1', [EMAIL])
  await query('DELETE FROM saved_search_alerts WHERE email = $1', [EMAIL])
  if (jobId) await query('DELETE FROM job_ads WHERE id = $1', [jobId])
  if (classifiedId) await query('DELETE FROM classified_ads WHERE id = $1', [classifiedId])
  await query('DELETE FROM notification_outbox WHERE recipient = $1', [CLASSIFIED_EMAIL])
  await query('DELETE FROM saved_search_alerts WHERE email = $1', [CLASSIFIED_EMAIL])
  await app?.close()
  await closePool()
})

async function api(method, url, body) {
  return app.inject({
    method,
    url,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: body } : {}),
  })
}

test('registering an alert never returns the token and is idempotent', async () => {
  const first = await api('POST', '/api/alerts', {
    email: EMAIL,
    kind: 'job',
    categorySlug: 'it',
    q: MARKET,
  })
  assert.equal(first.statusCode, 202)
  const firstBody = first.json()
  assert.ok(!('token' in firstBody) && !JSON.stringify(firstBody).includes('public_token'))
  assert.ok(!('created' in firstBody), 'پاسخ ثبت نباید وجود ایمیل را فاش کند')

  const second = await api('POST', '/api/alerts', {
    email: EMAIL,
    kind: 'job',
    categorySlug: 'it',
    q: MARKET,
  })
  assert.equal(second.statusCode, 202)
  assert.deepEqual(second.json(), firstBody)

  const { rows } = await query('SELECT public_token, status FROM saved_search_alerts WHERE email = $1', [
    EMAIL,
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'active')
  alertToken = rows[0].public_token

  const welcome = await query(
    `SELECT payload FROM notification_outbox
      WHERE recipient = $1 AND template = 'saved_alert_welcome'`,
    [EMAIL],
  )
  assert.equal(welcome.rows.length, 1)
  assert.equal(welcome.rows[0].payload.token, alertToken)
})

test('a saved search matches only new listings in its category and keyword', async () => {
  const { rows } = await query(
    `INSERT INTO job_ads
       (slug, category_id, location_id, title, description, employment_type,
        company_name, contact_email, status, published_at, expires_at)
     SELECT $1, c.id, l.id, $2, $3, 'full_time', 'Alert Test AB', $4,
            'active', now(), now() + interval '10 days'
       FROM job_categories c
       LEFT JOIN locations l ON l.slug = 'stockholm'
      WHERE c.slug = 'it'
     RETURNING id`,
    [`alert-job-${runId}`, `موقعیت ${MARKET}`, `شرح آزمون ${MARKET}`, EMAIL],
  )
  jobId = rows[0].id

  const stats = await runSavedSearchAlerts({ logger: silent })
  assert.ok(stats.enqueued >= 1)
  assert.ok(stats.checked >= 1)

  const { rows: digests } = await query(
    `SELECT payload FROM notification_outbox
      WHERE recipient = $1 AND template = 'saved_alert'`,
    [EMAIL],
  )
  assert.equal(digests.length, 1)
  const payload = digests[0].payload
  assert.equal(payload.items.length, 1)
  assert.match(payload.items[0].url, new RegExp(`/jobs/alert-job-${runId}$`))
  assert.match(payload.items[0].title, new RegExp(MARKET))
  assert.equal(payload.token, alertToken)
  assert.match(payload.filterLabel, /آگهی کاری/)

  // همان آگهی نباید در دور بعدی دوباره ایمیل شود (last_checked_at جلو رفته).
  await query(
    `UPDATE saved_search_alerts SET last_notified_at = now() - interval '2 hours'
      WHERE email = $1`,
    [EMAIL],
  )
  await runSavedSearchAlerts({ logger: silent })
  const { rows: after } = await query(
    `SELECT count(*)::int AS n FROM notification_outbox
      WHERE recipient = $1 AND template = 'saved_alert'`,
    [EMAIL],
  )
  assert.equal(after[0].n, 1)
})

test('classified alerts match the classified view and throttle a fresh digest', async () => {
  const saved = await createSavedAlert({
    email: CLASSIFIED_EMAIL,
    kind: 'classified',
    categorySlug: 'housing',
    q: MARKET,
  })
  assert.equal(saved.created, true)

  const { rows } = await query(
    `INSERT INTO classified_ads
       (slug, category_id, location_id, title, description, price_type, price_amount,
        currency, contact_name, contact_email, status, published_at, expires_at)
     SELECT $1, c.id, l.id, $2, $3, 'fixed', 100, 'SEK', 'Alert Test', $4,
            'active', now(), now() + interval '10 days'
       FROM classified_categories c
       LEFT JOIN locations l ON l.slug = 'stockholm'
      WHERE c.slug = 'housing'
     RETURNING id`,
    [`alert-classified-${runId}`, `آگهی ${MARKET}`, `توضیح ${MARKET}`, CLASSIFIED_EMAIL],
  )
  classifiedId = rows[0].id

  await query(
    `UPDATE saved_search_alerts SET created_at = now() - interval '2 hours', last_checked_at = now() - interval '2 hours'
      WHERE email = $1`,
    [CLASSIFIED_EMAIL],
  )
  const stats = await runSavedSearchAlerts({ logger: silent })
  assert.ok(stats.enqueued >= 1)

  const { rows: digests } = await query(
    `SELECT payload FROM notification_outbox
      WHERE recipient = $1 AND template = 'saved_alert'`,
    [CLASSIFIED_EMAIL],
  )
  const digest = digests.find((row) => row.payload.items.some((item) => item.url.includes('/classifieds/')))
  assert.ok(digest)
  assert.match(digest.payload.filterLabel, /آگهی متفرقه/)

  // پنجره را عقب می‌بریم تا همان آگهی دوباره «تازه» باشد؛ فقط throttle جلوی
  // digest دوم را می‌گیرد، و هشدارِ throttle‌شده اصلاً claim نمی‌شود (batch را پر نمی‌کند).
  await query(
    `UPDATE saved_search_alerts
        SET last_notified_at = now(), last_checked_at = '2000-01-01T00:00:00Z'
      WHERE email = $1`,
    [CLASSIFIED_EMAIL],
  )
  await runSavedSearchAlerts({ logger: silent, now: new Date(Date.now() + 1000) })
  const { rows: afterThrottle } = await query(
    `SELECT (SELECT count(*)::int FROM notification_outbox
              WHERE recipient = $1 AND template = 'saved_alert') AS digests,
            (SELECT last_checked_at FROM saved_search_alerts WHERE email = $1) AS checked_at`,
    [CLASSIFIED_EMAIL],
  )
  assert.equal(afterThrottle[0].digests, digests.length, 'digest دوم نباید در صف برود')
  assert.equal(
    new Date(afterThrottle[0].checked_at).toISOString(),
    '2000-01-01T00:00:00.000Z',
    'هشدار throttle‌شده نباید claim یا جلو برده شود',
  )
})

test('manage page exposes filters only, and unsubscribe is idempotent', async () => {
  const page = await api('GET', `/api/alerts/${alertToken}`)
  assert.equal(page.statusCode, 200)
  const body = page.json()
  assert.equal(body.kind, 'job')
  assert.equal(body.categoryLabel, 'IT و برنامه‌نویسی')
  assert.equal(body.status, 'active')
  assert.ok(!JSON.stringify(body).includes(EMAIL), 'ایمیل نباید در پاسخ مدیریت باشد')

  const off = await api('POST', `/api/alerts/${alertToken}/unsubscribe`)
  assert.equal(off.statusCode, 200)
  assert.equal(off.json().status, 'unsubscribed')

  const again = await api('POST', `/api/alerts/${alertToken}/unsubscribe`)
  assert.equal(again.statusCode, 200)

  const alert = await getSavedAlert(alertToken)
  assert.equal(alert.status, 'unsubscribed')
  assert.equal((await unsubscribeSavedAlert(alertToken)).unsubscribed, true)
})

test('digest and welcome templates carry real links and no placeholder', () => {
  const digest = renderNotification({
    template: 'saved_alert',
    payload: {
      kind: 'job',
      filterLabel: 'آگهی کاری · IT · «راننده»',
      token: TOKEN,
      items: [{ title: 'راننده توزیع', url: 'https://example.test/jobs/driver' }],
      hasMore: true,
    },
  })
  assert.ok(digest)
  assert.match(digest.subject, /آگهی تازه/)
  assert.ok(digest.text.includes('https://example.test/jobs/driver'))
  assert.ok(digest.text.includes(`/alerts/${TOKEN}`))

  const welcome = renderNotification({
    template: 'saved_alert_welcome',
    payload: { filterLabel: 'آگهی کاری · IT', token: TOKEN },
  })
  assert.ok(welcome)
  assert.ok(welcome.text.includes(`/alerts/${TOKEN}`))

  assert.equal(
    renderNotification({ template: 'saved_alert', payload: { items: [], filterLabel: 'x' } }),
    null,
  )
})

test('unsubscribe without a valid token is not a state change', async () => {
  const missing = await api('POST', '/api/alerts/not-a-token/unsubscribe')
  assert.equal(missing.statusCode, 404)
  const unknown = await query('SELECT count(*)::int AS n FROM saved_search_alerts WHERE status = $1', [
    'unsubscribed',
  ])
  assert.ok(unknown.rows[0].n >= 1)
  // createSavedAlert باید همان توکن ردیف لغوشده را برنگرداند و ردیف تازه بسازد.
  const fresh = await createSavedAlert({ email: EMAIL, kind: 'classified', categorySlug: 'housing' })
  assert.equal(fresh.created, true)
  await query('DELETE FROM saved_search_alerts WHERE email = $1 AND kind = $2', [EMAIL, 'classified'])
})
