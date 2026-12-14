import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { recordSearchQuery } from '../src/lib/searchStats.js'
import { runDailyRollup, createJobRegistry } from '../src/lib/scheduler.js'
import { createNoopTransport } from '../src/lib/outbox.js'

// خطاهای زیرساختی واقعی: نام جدول/ویو/تابع موقتاً عوض می‌شود تا مسیرهای
// catch که در شرایط عادی دیده نمی‌شوند با همان کد محصول اجرا شوند. هر تغییر
// در finally برگردانده می‌شود.

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
let app

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await app.close()
  await closePool()
})

test('a failed database read becomes the shared 500 envelope', async () => {
  await query('ALTER VIEW published_news RENAME TO published_news_fault')
  try {
    const response = await app.inject({ method: 'GET', url: '/api/news?limit=1' })
    assert.equal(response.statusCode, 500)
    assert.equal(response.json().code, 'server_error')
  } finally {
    await query('ALTER VIEW published_news_fault RENAME TO published_news')
  }
})

test('a non-unique signup database error is rethrown as a server error', async () => {
  await query('ALTER TABLE users RENAME TO users_fault')
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: { origin: 'http://localhost:5173' },
      payload: { displayName: 'خرابی پایگاه', email: `fault-${Date.now()}@example.test`, password: 'FaultPass123!' },
    })
    assert.equal(response.statusCode, 500)
    assert.equal(response.json().code, 'server_error')
  } finally {
    await query('ALTER TABLE users_fault RENAME TO users')
  }
})

test('a failed startup partition hook is logged and does not abort buildApp', async () => {
  await query('ALTER FUNCTION ensure_ad_event_partition(date) RENAME TO ensure_ad_event_partition_fault')
  try {
    const broken = await buildApp({ logger: false })
    await broken.ready()
    assert.equal(typeof broken.inject, 'function')
    await broken.close()
  } finally {
    await query('ALTER FUNCTION ensure_ad_event_partition_fault(date) RENAME TO ensure_ad_event_partition')
  }
})

test('a failed verification email does not fail signup', async () => {
  await query('ALTER TABLE notification_outbox RENAME TO notification_outbox_fault')
  const email = `fault-mail-${Date.now()}@example.test`
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: { origin: 'http://localhost:5173' },
      remoteAddress: `203.0.113.${(Date.now() % 200) + 1}`,
      payload: { displayName: 'خرابی ایمیل', email, password: 'FaultPass123!' },
    })
    assert.equal(response.statusCode, 201, response.body)
    assert.equal(response.json().user.email, email)
  } finally {
    await query('ALTER TABLE notification_outbox_fault RENAME TO notification_outbox')
    await query('DELETE FROM users WHERE email = $1', [email])
  }
})

test('latest-news answers fall back to the empty-site text when the view fails', async () => {
  await query('ALTER VIEW published_news RENAME TO published_news_fault')
  try {
    const script = `
      const { answerChat } = await import('./src/lib/chatbot/answer.js')
      const result = await answerChat('latest news on the site')
      console.log(JSON.stringify(result))
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT,
      env: process.env,
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.equal(result.status, 0, result.stderr)
    const parsed = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1))
    assert.equal(parsed.intent, 'latest-news')
    assert.match(parsed.reply, /No news has been published|publicerat innehåll|محتوای منتشرشده/)
  } finally {
    await query('ALTER VIEW published_news_fault RENAME TO published_news')
  }
})

test('rollup runs once per missing day and can be restored', async () => {
  await query('DROP TABLE IF EXISTS fault_stats_backup')
  await query('CREATE TABLE fault_stats_backup AS TABLE ad_stats_daily')
  await query('DELETE FROM ad_stats_daily')
  try {
    const result = await runDailyRollup({ logger: { info() {}, warn() {}, error() {} } })
    assert.equal(result.days, 1)
    assert.equal(typeof result.from, 'string')
  } finally {
    await query('DELETE FROM ad_stats_daily')
    await query('INSERT INTO ad_stats_daily SELECT * FROM fault_stats_backup')
    await query('DROP TABLE fault_stats_backup')
  }
})

test('a broken audit chain is reported as an error by the scheduled check', async () => {
  const inserted = await query(
    `INSERT INTO admin_audit_log (action, entity_type, prev_hash, chain_hash)
     VALUES ('fault', 'fault', 'broken-prev', 'broken-hash') RETURNING id`,
  )
  await query(`UPDATE admin_audit_log SET action = 'fault-tamper' WHERE id = $1`, [
    inserted.rows[0].id,
  ])
  const errors = []
  try {
    const jobs = createJobRegistry({
      logger: { info() {}, warn() {}, error: (...args) => errors.push(args) },
      transport: createNoopTransport(),
    })
    const job = jobs.find((item) => item.name === 'audit_chain_check')
    const broken = await job.handler()
    assert.ok(broken > 0)
    assert.ok(errors.length >= 1)
  } finally {
    await query('DELETE FROM admin_audit_log WHERE id = $1', [inserted.rows[0].id])
  }
})

test('search stats write failures are swallowed and reported as false', async () => {
  await query('ALTER TABLE search_stats_daily RENAME TO search_stats_daily_fault')
  try {
    const warnings = []
    const recorded = await recordSearchQuery({
      scope: 'news',
      term: 'fault injection term',
      logger: { warn: (...args) => warnings.push(args) },
    })
    assert.equal(recorded, false)
    assert.equal(warnings.length, 1)
  } finally {
    await query('ALTER TABLE search_stats_daily_fault RENAME TO search_stats_daily')
  }
})

test('site snapshot returns an empty snapshot instead of throwing on a failed view', async () => {
  await query('ALTER VIEW published_news RENAME TO published_news_fault')
  try {
    const script = `
      const { readSiteSnapshot } = await import('./src/lib/chatbot/siteContext.js')
      const snapshot = await readSiteSnapshot()
      console.log(JSON.stringify(snapshot))
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT,
      env: process.env,
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.equal(result.status, 0, result.stderr)
    const parsed = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1))
    assert.deepEqual(parsed, { counts: null, latestNews: [] })
  } finally {
    await query('ALTER VIEW published_news_fault RENAME TO published_news')
  }
})
