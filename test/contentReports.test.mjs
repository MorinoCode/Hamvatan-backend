import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// مسیر گزارش تخلف: ثبت عمومی (با ادغام گزارش تکراری)، صف پنل، برداشتن soft
// محتوا و ثبت در audit. خبر با SQL ساخته می‌شود چون فرم عمومی برای انتشار خبر
// وجود ندارد؛ آگهی از همان مسیر عمومی ثبت و بعد فعال می‌شود.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `report-admin-${runId}@example.test`
const MODERATOR_EMAIL = `report-mod-${runId}@example.test`
const PASSWORD = 'ContentReports123'
const LISTING_EMAIL = `report-listing-${runId}@example.test`
const NEWS_SLUG = `report-news-${runId}`

let app
let adminCookie
let moderatorCookie
let classifiedId
let classifiedSlug
let newsId
let jobId
const reportIds = []

async function api(method, url, { body, cookie, remoteAddress = '203.0.113.170' } = {}) {
  const fullUrl = url.startsWith('/api/') ? url : `/api${url}`
  const response = await app.inject({
    method,
    url: fullUrl,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress,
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

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function signup(email, displayName, role) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.171',
    payload: { displayName, email, password: PASSWORD },
  })
  assert.equal(response.statusCode, 201, response.body)
  if (role !== 'member') await query('UPDATE users SET role = $1 WHERE email = $2', [role, email])
  return cookieOf(response)
}

before(async () => {
  app = await buildApp({ logger: false })
  adminCookie = await signup(ADMIN_EMAIL, 'مدیر گزارش آزمون', 'admin')
  moderatorCookie = await signup(MODERATOR_EMAIL, 'ناظر گزارش آزمون', 'moderator')

  const classified = await api('POST', '/api/classifieds', {
    cookie: adminCookie,
    body: {
      title: `آگهی گزارش‌شدنی ${runId}`,
      description: 'توضیح کامل آگهی متفرقه برای آزمون گزارش تخلف',
      categorySlug: 'housing',
      citySlug: 'stockholm',
      priceType: 'fixed',
      priceAmount: 4000,
      contactName: 'آزمون گزارش',
      contactEmail: LISTING_EMAIL,
    },
  })
  assert.equal(classified.status, 201, classified.body)
  classifiedId = classified.body.id
  classifiedSlug = classified.body.slug
  await query(
    `UPDATE classified_ads
        SET status = 'active', published_at = now(), expires_at = now() + interval '10 days'
      WHERE id = $1`,
    [classifiedId],
  )

  const { rows: categories } = await query(
    'SELECT id FROM news_categories WHERE is_active ORDER BY id LIMIT 1',
  )
  assert.ok(categories[0], 'دسته خبر برای آزمون لازم است')
  const { rows: news } = await query(
    `INSERT INTO news_articles (slug, category_id, title, summary, body, status, published_at)
     VALUES ($1, $2, $3, $4, $5, 'published', now())
     RETURNING id`,
    [
      NEWS_SLUG,
      categories[0].id,
      `خبر نقل‌شده ${runId}`,
      'خلاصه خبر برای آزمون گزارش حق نشر',
      'متن خبر برای آزمون گزارش تخلف.',
    ],
  )
  newsId = news[0].id
})

after(async () => {
  // audit عمداً حذف نمی‌شود تا زنجیره hash نشکند.
  await query('DELETE FROM content_reports WHERE target_type = $1 AND target_id = $2', [
    'classified',
    classifiedId,
  ])
  await query('DELETE FROM content_reports WHERE target_type = $1 AND target_id = $2', [
    'news',
    newsId,
  ])
  await query('DELETE FROM notification_outbox WHERE recipient = $1', [LISTING_EMAIL])
  await query('DELETE FROM classified_ads WHERE id = $1', [classifiedId])
  await query('DELETE FROM content_reports WHERE target_type = $1 AND target_id = $2', [
    'job',
    jobId,
  ])
  await query('DELETE FROM job_ads WHERE id = $1', [jobId])
  await query('DELETE FROM news_articles WHERE slug = $1', [NEWS_SLUG])
  await query('DELETE FROM users WHERE email = ANY($1)', [[ADMIN_EMAIL, MODERATOR_EMAIL]])
  await app.close()
  await closePool()
})

test('public report merges duplicates and validates its input', async () => {
  const first = await api('POST', '/api/reports', {
    body: {
      targetType: 'classified',
      targetId: classifiedId,
      reason: 'scam',
      details: 'فروشنده درخواست بیعانه خارج از سایت داشت.',
    },
  })
  assert.equal(first.status, 201, first.body)
  assert.equal(first.body.ok, true)
  assert.equal(first.body.id, undefined, 'شناسه گزارش به عموم برنمی‌گردد')
  assert.match(first.headers['cache-control'] ?? '', /no-store/)

  const second = await api('POST', '/api/reports', {
    body: {
      targetType: 'classified',
      targetId: classifiedId,
      reason: 'scam',
      reporterEmail: 'reporter@example.test',
    },
  })
  assert.equal(second.status, 201, second.body)

  const { rows } = await query(
    "SELECT id, report_count, status, reporter_email FROM content_reports WHERE target_type = 'classified' AND target_id = $1",
    [classifiedId],
  )
  assert.equal(rows.length, 1, 'گزارش تکراری ردیف دوم نمی‌سازد')
  assert.equal(rows[0].report_count, 2)
  assert.equal(rows[0].status, 'open')
  assert.equal(rows[0].reporter_email, 'reporter@example.test')
  reportIds.push(rows[0].id)

  const otherWithoutDetails = await api('POST', '/api/reports', {
    body: { targetType: 'classified', targetId: classifiedId, reason: 'other' },
  })
  assert.equal(otherWithoutDetails.status, 422)
  assert.ok(otherWithoutDetails.body.fields.details)

  const unknownKey = await api('POST', '/api/reports', {
    body: {
      targetType: 'classified',
      targetId: classifiedId,
      reason: 'spam',
      internalNote: 'should not pass',
    },
  })
  assert.equal(unknownKey.status, 422)

  const missing = await api('POST', '/api/reports', {
    body: { targetType: 'classified', targetId: '999999999', reason: 'spam' },
  })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.code, 'target_not_found')
})

test('invalid reporter email gets a field-level 422', async () => {
  const response = await api('POST', '/api/reports', {
    body: {
      targetType: 'classified',
      targetId: classifiedId,
      reason: 'spam',
      reporterEmail: 'not-an-email',
    },
    remoteAddress: '203.0.113.177',
  })
  assert.equal(response.status, 422, response.body)
  assert.ok(response.body.fields.reporterEmail)
})

test('public report route rate-limits one IP after five submissions', async () => {
  const statuses = []
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await api('POST', '/api/reports', {
      // خبر، نه آگهی: شمارندهٔ آگهی در تست صف بعدی ثابت است.
      body: { targetType: 'news', targetId: String(newsId), reason: 'spam' },
      remoteAddress: '203.0.113.178',
    })
    statuses.push(response.status)
  }
  assert.deepEqual(statuses.slice(0, 5), [201, 201, 201, 201, 201])
  assert.equal(statuses[5], 429)
})

test('job reports expose the public job URL to the panel', async () => {
  const inserted = await query(
    `INSERT INTO job_ads (slug, category_id, location_id, company_name, contact_email, title, description, status, published_at, expires_at)
     VALUES ($1, (SELECT id FROM job_categories ORDER BY id LIMIT 1),
             (SELECT id FROM locations ORDER BY id LIMIT 1),
             'Test Company', 'jobs@example.test', 'Job report target', 'توضیح آزمون گزارش شغل', 'active', now(), now() + interval '30 days')
     RETURNING id`,
    [`report-job-${runId}`],
  )
  jobId = String(inserted.rows[0].id)
  const report = await api('POST', '/api/reports', {
    body: { targetType: 'job', targetId: jobId, reason: 'spam' },
    remoteAddress: '203.0.113.171',
  })
  assert.equal(report.status, 201, report.body)
  const queue = await api('GET', '/api/admin/content-reports?status=open&targetType=job', {
    cookie: adminCookie,
  })
  assert.equal(queue.status, 200, queue.body)
  const row = queue.body.items.find((item) => item.targetId === jobId)
  assert.ok(row)
  assert.match(row.targetUrl, /^\/jobs\//)
  reportIds.push(row.id)
})

test('queue is staff-only, moderator sees it, and remove archives news', async () => {
  const anonymous = await api('GET', '/api/admin/content-reports')
  assert.equal(anonymous.status, 401)

  const moderator = await api('GET', '/api/admin/content-reports?status=open', {
    cookie: moderatorCookie,
  })
  assert.equal(moderator.status, 200, moderator.body)
  const item = moderator.body.items.find(
    (row) => row.targetType === 'classified' && row.targetId === String(classifiedId),
  )
  assert.ok(item, 'گزارش در صف ناظر دیده می‌شود')
  assert.equal(item.reportCount, 2)
  assert.equal(item.reason, 'scam')
  assert.match(item.targetUrl, /^\/classifieds\//)
  assert.ok(moderator.body.summary.open >= 1)

  // رد گزارش: محتوا دست‌نخورده می‌ماند و ردیف بسته می‌شود.
  const dismiss = await api('POST', `/api/admin/content-reports/${item.id}/resolve`, {
    body: { action: 'dismiss', note: 'بررسی شد؛ تخلفی پیدا نشد.' },
    cookie: moderatorCookie,
  })
  assert.equal(dismiss.status, 200, dismiss.body)
  assert.equal(dismiss.body.status, 'dismissed')
  assert.equal(dismiss.body.actionTaken, 'none')

  const again = await api('POST', `/api/admin/content-reports/${item.id}/resolve`, {
    body: { action: 'dismiss' },
    cookie: moderatorCookie,
  })
  assert.equal(again.status, 409)
  assert.equal(again.body.code, 'already_reviewed')

  const { rows: stillActive } = await query('SELECT status FROM classified_ads WHERE id = $1', [
    classifiedId,
  ])
  assert.equal(stillActive[0].status, 'active')

  // گزارش تازه پس از بسته‌شدن، همان ردیف را دوباره باز می‌کند.
  // IP جدا، چون سقف نرخ مسیر گزارش به ازای هر IP در ۱۰ دقیقه ۵ است.
  const reopen = await api('POST', '/api/reports', {
    body: { targetType: 'classified', targetId: classifiedId, reason: 'spam' },
    remoteAddress: '203.0.113.172',
  })
  assert.equal(reopen.status, 201, reopen.body)
  const { rows: reopened } = await query(
    'SELECT status, report_count FROM content_reports WHERE id = $1',
    [item.id],
  )
  assert.equal(reopened[0].status, 'open')
  assert.equal(reopened[0].report_count, 3)

  // خبر: گزارش با دلیل حق نشر و سپس برداشتن soft.
  const reportNews = await api('POST', '/api/reports', {
    body: {
      targetType: 'news',
      targetId: String(newsId),
      reason: 'copyright',
      details: 'این متن ترجمهٔ بدون اجازهٔ منبع سوئدی است.',
    },
    remoteAddress: '203.0.113.174',
  })
  assert.equal(reportNews.status, 201, reportNews.body)

  const queue = await api('GET', '/api/admin/content-reports?status=open&targetType=news', {
    cookie: adminCookie,
  })
  assert.equal(queue.status, 200, queue.body)
  const newsReport = queue.body.items.find((row) => row.targetId === String(newsId))
  assert.ok(newsReport)
  reportIds.push(newsReport.id)

  const remove = await api('POST', `/api/admin/content-reports/${newsReport.id}/resolve`, {
    body: { action: 'remove', note: 'نقض حق نشر؛ متن برداشته شد.' },
    cookie: adminCookie,
  })
  assert.equal(remove.status, 200, remove.body)
  assert.equal(remove.body.status, 'resolved')
  assert.equal(remove.body.actionTaken, 'removed')

  const { rows: newsRow } = await query('SELECT status FROM news_articles WHERE id = $1', [newsId])
  assert.equal(newsRow[0].status, 'archived')

  const publicNews = await api('GET', `/api/news/${NEWS_SLUG}`)
  assert.equal(publicNews.status, 404, 'خبر برداشته‌شده از مسیر عمومی حذف می‌شود')

  const { rows: audits } = await query(
    `SELECT action FROM admin_audit_log
      WHERE entity_type IN ('report', 'news') AND entity_id = ANY($1::text[])
      ORDER BY id`,
    [[String(newsReport.id), String(newsId)]],
  )
  const actions = audits.map((row) => row.action)
  assert.ok(actions.includes('report.remove'))
  assert.ok(actions.includes('news.archive'))

  // محتوای بایگانی‌شده دیگر گزارش‌پذیر نیست (فرم فقط روی صفحات عمومی است).
  const archivedReport = await api('POST', '/api/reports', {
    body: {
      targetType: 'news',
      targetId: String(newsId),
      reason: 'copyright',
    },
    remoteAddress: '203.0.113.175',
  })
  assert.equal(archivedReport.status, 404, 'خبر بایگانی‌شده دیگر گزارش‌پذیر نیست')
})

test('removing a reported listing is soft, notifies the owner and keeps the row', async () => {
  const { rows } = await query(
    "SELECT id FROM content_reports WHERE target_type = 'classified' AND target_id = $1",
    [classifiedId],
  )

  // پنل یادداشت خالی را null می‌فرستد؛ این بدنه نباید ۴۲۲ بدهد.
  const dismissWithoutNote = await api(
    'POST',
    `/api/admin/content-reports/${rows[0].id}/resolve`,
    { body: { action: 'dismiss', note: null }, cookie: adminCookie },
  )
  assert.equal(dismissWithoutNote.status, 200, dismissWithoutNote.body)
  assert.equal(dismissWithoutNote.body.status, 'dismissed')

  const reopen = await api('POST', '/api/reports', {
    body: { targetType: 'classified', targetId: classifiedId, reason: 'scam' },
    remoteAddress: '203.0.113.176',
  })
  assert.equal(reopen.status, 201, reopen.body)

  const remove = await api('POST', `/api/admin/content-reports/${rows[0].id}/resolve`, {
    body: { action: 'remove', note: 'آگهی مشکوک به کلاهبرداری بود.' },
    cookie: adminCookie,
  })
  assert.equal(remove.status, 200, remove.body)
  assert.equal(remove.body.actionTaken, 'removed')

  const { rows: listing } = await query(
    'SELECT status, rejection_reason, review_note FROM classified_ads WHERE id = $1',
    [classifiedId],
  )
  assert.equal(listing[0].status, 'rejected')
  assert.equal(listing[0].rejection_reason, 'prohibited')
  assert.match(listing[0].review_note, /کلاهبرداری/)

  const { rows: outbox } = await query(
    `SELECT template FROM notification_outbox WHERE recipient = $1`,
    [LISTING_EMAIL],
  )
  assert.ok(outbox.some((row) => row.template === 'listing_rejected'))

  const publicDetail = await api('GET', `/api/classifieds/${classifiedSlug}`)
  assert.equal(publicDetail.status, 404)
})

test('moderator cannot remove reported news or business (admin only)', async () => {
  const { rows: categories } = await query(
    'SELECT id FROM business_categories ORDER BY id LIMIT 1',
  )
  assert.ok(categories[0], 'دسته کسب‌وکار برای آزمون لازم است')
  const bizSlug = `report-biz-${runId}`
  const { rows: bizRows } = await query(
    `INSERT INTO companies (slug, name, category_id, tagline, is_published, published_at)
     VALUES ($1, $2, $3, 'توضیح کوتاه', true, now())
     RETURNING id`,
    [bizSlug, `کسب‌وکار آزمون ${runId}`, categories[0].id],
  )
  const bizId = String(bizRows[0].id)

  try {
    const reported = await api('POST', '/api/reports', {
      body: { targetType: 'business', targetId: bizId, reason: 'spam' },
      remoteAddress: '203.0.113.179',
    })
    assert.equal(reported.status, 201, reported.body)

    const { rows: reportRows } = await query(
      "SELECT id FROM content_reports WHERE target_type = 'business' AND target_id = $1::bigint",
      [bizId],
    )
    assert.ok(reportRows[0]?.id, 'ردیف گزارش کسب‌وکار باید ثبت شده باشد')

    const modRemove = await api('POST', `/api/admin/content-reports/${reportRows[0].id}/resolve`, {
      body: { action: 'remove', note: 'تلاش ناظر برای برداشتن کسب‌وکار' },
      cookie: moderatorCookie,
    })
    assert.equal(modRemove.status, 403, 'ناظر نباید بتواند کسب‌وکار را بردارد')
  } finally {
    await query("DELETE FROM content_reports WHERE target_type = 'business' AND target_id = $1::bigint", [bizId])
    await query('DELETE FROM companies WHERE id = $1::bigint', [bizId])
  }
})
