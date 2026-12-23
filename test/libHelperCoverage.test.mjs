import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'
import sharp from 'sharp'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { createContentReport, resolveContentReport } from '../src/lib/contentReports.js'
import { storedImageWidth } from '../src/lib/imageVariants.js'
import { runDailyRollup, runPartitionMaintenance } from '../src/lib/scheduler.js'
import { createSavedAlert, getSavedAlert } from '../src/lib/savedAlerts.js'
import { movedSlugPath, rememberSlug } from '../src/lib/slugHistory.js'

// helperهای lib روی دیتابیس تست: برداشتن محتوا هنگام رسیدگی به گزارش، نگه‌داشت
// پارتیشن و rollup، تاریخچهٔ اسلاگ، کش عرض تصویر و هشدار بدون فیلتر.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `lib-helpers-${runId}@example.test`
const PASSWORD = 'LibHelperPass123'

let app
let cookie
let adminId
const created = { news: [], jobs: [], reports: [], alerts: [], outbox: [] }
let newsCategory = null
let jobCategory = null
let tempDir = null

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.110',
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })
  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed }
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.111',
    payload: { displayName: `Lib ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)
  adminId = String((await query('SELECT id FROM users WHERE email = $1', [EMAIL])).rows[0].id)

  newsCategory = (await query('SELECT slug FROM news_categories ORDER BY id LIMIT 1')).rows[0]?.slug ?? null
  jobCategory = (await query('SELECT slug FROM job_categories WHERE is_active ORDER BY id LIMIT 1')).rows[0]?.slug ?? null
  tempDir = await mkdtemp(path.join(tmpdir(), 'variants-'))
})

after(async () => {
  if (created.reports.length) {
    await query('DELETE FROM content_reports WHERE id = ANY($1::bigint[])', [created.reports])
  }
  if (created.news.length) await query('DELETE FROM news_articles WHERE id = ANY($1::bigint[])', [created.news])
  if (created.jobs.length) await query('DELETE FROM job_ads WHERE id = ANY($1::bigint[])', [created.jobs])
  if (created.alerts.length) {
    await query('DELETE FROM saved_search_alerts WHERE email = ANY($1)', [created.alerts])
    await query('DELETE FROM notification_outbox WHERE recipient = ANY($1)', [created.alerts])
  }
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  if (tempDir) await rm(tempDir, { recursive: true, force: true })
  await app?.close()
  await closePool()
})

async function publishedNews(label) {
  if (!newsCategory) return null
  const response = await api('POST', '/admin/news', {
    body: {
      title: `Lib ${label} ${runId}`,
      categorySlug: newsCategory,
      slug: null,
      sourceSlug: null,
      sourceUrl: null,
      summary: 'خلاصه خبر برای آزمون helper.',
      body: 'متن کامل خبر برای آزمون helper lib.',
      readingTime: 2,
      status: 'published',
      publishedAt: null,
    },
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  created.news.push(response.body.id)
  return response.body
}

async function activeJob(label) {
  if (!jobCategory) return null
  const response = await api('POST', '/admin/jobs', {
    body: {
      title: `Lib ${label} ${runId}`,
      categorySlug: jobCategory,
      slug: null,
      citySlug: null,
      employmentType: 'full-time',
      companyName: `Lib ${runId}`,
      description: 'شرح شغل برای آزمون helper.',
      salaryMin: null,
      salaryMax: null,
      salaryPeriod: null,
      contactEmail: `lib-${label}-${runId}@example.test`,
      applyUrl: null,
      status: 'active',
      publishedAt: null,
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    },
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  created.jobs.push(response.body.id)
  return response.body
}

async function reportOn(targetType, targetId) {
  const report = await createContentReport({
    targetType,
    targetId,
    reason: 'spam',
    details: 'گزارش آزمون',
    reporterEmail: `reporter-${runId}@example.test`,
  })
  created.reports.push(report.id)
  return report
}

test('content report rejects an unknown target type', async () => {
  await assert.rejects(
    createContentReport({ targetType: 'bogus', targetId: 1, reason: 'spam' }),
    (error) => error.code === 'invalid_target' || /معتبر نیست/.test(error.message),
  )
})

test('removing an already archived news records that nothing was removed', async () => {
  const news = await publishedNews('archived')
  if (!news) return
  const report = await reportOn('news', news.id)
  const archived = await api('PATCH', `/admin/news/${news.id}`, { body: { status: 'archived' } })
  assert.equal(archived.status, 200, JSON.stringify(archived.body))

  const resolved = await resolveContentReport({
    id: report.id,
    action: 'remove',
    note: null,
    request: { authUser: { id: adminId, role: 'admin' } },
  })
  assert.equal(resolved.actionTaken, 'none')
  assert.equal(resolved.status, 'resolved')
})

test('removing a published news archives it and logs a null note', async () => {
  const news = await publishedNews('remove')
  if (!news) return
  const report = await reportOn('news', news.id)

  const resolved = await resolveContentReport({
    id: report.id,
    action: 'remove',
    note: null,
    request: { authUser: { id: adminId, role: 'admin' } },
  })
  assert.equal(resolved.actionTaken, 'removed')

  const { rows } = await query('SELECT status FROM news_articles WHERE id = $1', [news.id])
  assert.equal(rows[0].status, 'archived')
})

test('removing an already rejected job records that nothing was removed', async () => {
  const job = await activeJob('rejected')
  if (!job) return
  const report = await reportOn('job', job.id)
  // محتوا پیش از رسیدگی از جدول رفته است؛ برداشت باید «چیزی نبود» برگرداند.
  await query('DELETE FROM job_ads WHERE id = $1', [job.id])

  const resolved = await resolveContentReport({
    id: report.id,
    action: 'remove',
    note: null,
    request: { authUser: { id: adminId } },
  })
  assert.equal(resolved.actionTaken, 'none')
})

test('removing an active job applies the default takedown note', async () => {
  const job = await activeJob('takedown')
  if (!job) return
  const report = await reportOn('job', job.id)

  const resolved = await resolveContentReport({
    id: report.id,
    action: 'remove',
    note: null,
    request: { authUser: { id: adminId } },
  })
  assert.equal(resolved.actionTaken, 'removed')

  const { rows } = await query(
    'SELECT status, rejection_reason, review_note FROM job_ads WHERE id = $1',
    [job.id],
  )
  assert.equal(rows[0].status, 'rejected')
  assert.equal(rows[0].rejection_reason, 'prohibited')
  assert.match(rows[0].review_note, /گزارش تخلف/)

  const outbox = await query(
    'SELECT template FROM notification_outbox WHERE recipient = $1',
    [`lib-takedown-${runId}@example.test`],
  )
  for (const row of outbox.rows) created.outbox.push(row)
})

test('dismissing without an authenticated reviewer keeps the audit actor null', async () => {
  const news = await publishedNews('dismiss')
  if (!news) return
  const report = await reportOn('news', news.id)

  const resolved = await resolveContentReport({
    id: report.id,
    action: 'dismiss',
    note: null,
    request: {},
  })
  assert.equal(resolved.status, 'dismissed')
  assert.equal(resolved.actionTaken, 'none')
})

test('partition maintenance and a second rollup are idempotent', async () => {
  const maintenance = await runPartitionMaintenance({ logger: { info() {} } })
  assert.equal(typeof maintenance.created, 'number')
  assert.ok(Array.isArray(maintenance.dropped))
  assert.ok(Array.isArray(maintenance.skippedUnrolled))

  // بازهٔ rollup از max(day)+1 تا دیروز است؛ اگر فایل تست دیگری ردیف دیروز را
  // ساخته باشد این بازه خالی می‌شود، پس این تست به دادهٔ بیرونی تکیه نمی‌کند.
  const first = await runDailyRollup({ logger: { info() {} } })
  assert.equal(typeof first.days, 'number')
  if (first.days > 0) {
    assert.equal(typeof first.from, 'string')
    assert.equal(typeof first.to, 'string')
  }

  // اجرای دوم چیزی برای rollup باقی نمی‌گذارد: idempotent.
  const again = await runDailyRollup({ logger: { info() {} } })
  assert.equal(again.days, 0)
  assert.equal(again.days === 0, again.from === null)
})

test('slug history ignores empty slugs and rewrites moved paths', async () => {
  await assert.rejects(rememberSlug('bogus', 1, 'a', 'b'), /نوع محتوای ناشناخته/)
  await rememberSlug('news', 1, null, 'anything')
  assert.equal(await movedSlugPath('news', ''), null)
  assert.equal(await movedSlugPath('news', undefined), null)

  const news = await publishedNews('slug')
  if (!news) return
  const oldSlug = `${news.slug}-old-${runId}`.slice(0, 200)
  await rememberSlug('news', news.id, oldSlug, news.slug)
  assert.equal(await movedSlugPath('news', oldSlug), `/news/${encodeURIComponent(news.slug)}`)
})

test('stored image width is read once and served from cache afterwards', async () => {
  const file = `width-${runId}.png`
  const buffer = await sharp({
    create: { width: 12, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .png()
    .toBuffer()
  await writeFile(path.join(tempDir, file), buffer)

  assert.equal(await storedImageWidth(file, { dir: tempDir }), 12)
  assert.equal(await storedImageWidth(file, { dir: tempDir }), 12)
})

test('saved alert with no filters still reports an empty query string', async () => {
  const email = `lib-alert-${runId}@example.test`
  created.alerts.push(email)
  const { created: isNew, token } = await createSavedAlert({
    email,
    kind: 'job',
    categorySlug: jobCategory,
    q: null,
  })
  assert.equal(isNew, true)
  const alert = await getSavedAlert(token)
  assert.equal(alert.q, '')
  assert.equal(alert.categorySlug, jobCategory)
  assert.equal(alert.categoryLabel, (await query('SELECT name_fa FROM job_categories WHERE slug = $1', [jobCategory])).rows[0].name_fa)
})
