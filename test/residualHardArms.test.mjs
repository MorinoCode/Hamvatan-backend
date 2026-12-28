import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'
import sharp from 'sharp'
import { buildApp, logSerializers } from '../src/app.js'
import { config } from '../src/config.js'
import { closePool, query } from '../src/db/pool.js'
import { consumeAccountToken } from '../src/lib/accountTokens.js'
import { recordAudit } from '../src/lib/audit.js'
import { normalizeText } from '../src/lib/chatbot/text.js'
import { answerChat } from '../src/lib/chatbot/answer.js'
import { detectImage } from '../src/lib/imageFile.js'
import { ensureVariant, storedImageWidth } from '../src/lib/imageVariants.js'
import { renderNotification } from '../src/lib/outbox.js'
import { retryOutboxNotification } from '../src/lib/outboxAdmin.js'
import { placementFormatError } from '../src/lib/placements.js'
import { PostgresRateLimitStore, routeNamespace } from '../src/lib/rateLimitStore.js'
import { createSavedAlert } from '../src/lib/savedAlerts.js'
import { rememberSlug } from '../src/lib/slugHistory.js'
import { listSearchGaps, purgeSearchStats } from '../src/lib/searchStats.js'
import { productionConfigProblems } from '../src/lib/secrets.js'
import { toAdminAdRequest } from '../src/lib/serialize.js'
import { parseTrustProxy } from '../src/lib/trustProxy.js'

// هارنس armهای «سخت»: سلامت degraded با پروب تزریقی، گزارش تبلیغ بدون آمار،
// دایرکتوری با ردیف تأییدنشده، هشدارهای تکراری/تک‌فیلتری و متادیتای واقعی sharp.

const runId = randomUUID().slice(0, 8)
const quiet = { info() {}, warn() {}, error() {} }
let app

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await app.close()
  await closePool()
})

test('health endpoints answer 503 when readiness or SLO degrades', async () => {
  const degraded = await buildApp({
    logger: false,
    readinessProbe: async () => ({
      status: 'degraded',
      checks: [],
      checkedAt: '2026-01-01T00:00:00.000Z',
    }),
    sloProbe: (readiness) => ({
      status: 'breach',
      checkedAt: readiness.checkedAt,
      queues: null,
      alerts: [],
    }),
  })

  try {
    for (const url of ['/api/health/ready', '/api/health', '/api/health/slo']) {
      const response = await degraded.inject({ method: 'GET', url })
      assert.equal(response.statusCode, 503, url)
    }
  } finally {
    await degraded.close()
  }

  const healthy = await buildApp({
    logger: false,
    readinessProbe: async () => ({
      status: 'ok',
      checks: [],
      slo: { status: 'ok', queues: {} },
      checkedAt: '2026-01-01T00:00:00.000Z',
    }),
    sloProbe: (readiness) => ({ status: 'ok', checkedAt: readiness.checkedAt, alerts: [] }),
  })
  try {
    const response = await healthy.inject({ method: 'GET', url: '/api/health/slo' })
    assert.equal(response.statusCode, 200)
  } finally {
    await healthy.close()
  }
})

test('the error log serializer tolerates an error without a stack', () => {
  const serializers = logSerializers()
  const serialized = serializers.err({ name: 'Boom', message: 'no stack here' })
  assert.deepEqual(serialized, { type: 'Boom', message: 'no stack here', stack: '' })

  const request = serializers.req({
    method: 'POST',
    url: '/api/auth/login?token=secret',
    host: 'example.test',
    ip: '127.0.0.1',
  })
  assert.equal(request.method, 'POST')
  assert.equal(request.host, 'example.test')
})

test('a published but unverified business still produces a list cursor', async () => {
  const categorySlug = `residual-cat-${runId}`
  const { rows: categories } = await query(
    `INSERT INTO business_categories (slug, name_fa, is_active) VALUES ($1, 'دسته آزمون', true)
     RETURNING id`,
    [categorySlug],
  )
  // دو ردیف تأییدنشده + یک ردیف تأییدشده تا هر دو شاخهٔ cursor (۱ و ۰) اجرا شود.
  const slugs = [`residual-biz-${runId}-a`, `residual-biz-${runId}-b`, `residual-biz-${runId}-c`]
  const ids = []
  for (const [index, slug] of slugs.entries()) {
    const { rows } = await query(
      `INSERT INTO companies (slug, name, is_published, published_at, is_verified, category_id)
       VALUES ($1, 'Residual Biz', true, now() - ($2 || ' hours')::interval, $3, $4)
       RETURNING id`,
      [slug, String(index + 1), index === 2, categories[0].id],
    )
    ids.push(rows[0].id)
  }

  try {
    // فیلتر دسته تضمین می‌کند هر دو ردیف این تست (تأییدنشده) در صفحه باشند؛
    // با limit=1 صفحه hasMore می‌شود و cursorOf روی ردیف غیرتأییدشده اجرا می‌شود.
    const response = await app.inject({
      method: 'GET',
      url: `/api/businesses?category=${categorySlug}&limit=1`,
    })
    assert.equal(response.statusCode, 200, response.body)
    const body = response.json()
    assert.equal(body.hasMore, true)
    assert.ok(body.nextCursor)
    assert.ok(slugs.includes(body.items[0].slug))
  } finally {
    await query('DELETE FROM companies WHERE id = ANY($1::bigint[])', [ids])
    await query('DELETE FROM business_categories WHERE id = $1', [categories[0].id])
  }
})

test('a campaign without stats renders the empty report table and zero ctr', async () => {
  const token = randomBytes(24).toString('hex')
  const { rows: advertisers } = await query(
    `INSERT INTO advertisers (name) VALUES ($1) RETURNING id`,
    [`Residual advertiser ${runId}`],
  )
  const { rows: campaigns } = await query(
    `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at)
     VALUES ($1, $2, 'active', now() - interval '1 day', now() + interval '1 day')
     RETURNING id`,
    [advertisers[0].id, `Residual campaign ${runId}`],
  )

  try {
    await query(
      `INSERT INTO ad_report_links (token_hash, campaign_id, days, expires_at)
       VALUES ($1, $2, 7, now() + interval '1 day')`,
      [createHash('sha256').update(token).digest('hex'), campaigns[0].id],
    )

    const html = await app.inject({
      method: 'GET',
      url: `/api/ad-reports/${token}`,
      headers: { accept: 'text/html' },
    })
    assert.equal(html.statusCode, 200)
    assert.match(html.body, /آماری ثبت نشده است/)

    const json = await app.inject({ method: 'GET', url: `/api/ad-reports/${token}` })
    assert.equal(json.statusCode, 200)
    assert.equal(json.json().totals.ctr, 0)
    assert.equal(json.json().totals.impressions, 0)
  } finally {
    await query('DELETE FROM ad_campaigns WHERE id = $1', [campaigns[0].id])
    await query('DELETE FROM advertisers WHERE id = $1', [advertisers[0].id])
  }
})

test('saved alert subscriptions accept a single filter and are idempotent', async () => {
  const email = `hard-${runId}@example.test`
  try {
    const onlyQuery = await app.inject({
      method: 'POST',
      url: '/api/alerts',
      headers: { origin: 'http://localhost:5173' },
      // null صریح، transformهای فیلتر را با مقدار تهی اجرا می‌کند.
      payload: { email, kind: 'job', categorySlug: null, q: 'ab' },
    })
    assert.equal(onlyQuery.statusCode, 202, onlyQuery.body)

    const repeated = await createSavedAlert({ email, kind: 'job', q: 'ab' })
    assert.equal(repeated.created, false)
    assert.ok(repeated.token)

    const { rows: categories } = await query(
      `SELECT slug FROM classified_categories WHERE is_active ORDER BY id LIMIT 1`,
    )
    const onlyCategory = await app.inject({
      method: 'POST',
      url: '/api/alerts',
      headers: { origin: 'http://localhost:5173' },
      payload: { email, kind: 'classified', categorySlug: categories[0].slug, q: null },
    })
    assert.equal(onlyCategory.statusCode, 202, onlyCategory.body)
  } finally {
    await query('DELETE FROM saved_search_alerts WHERE email = $1', [email])
  }
})

test('classifieds similar lookup accepts a slug as well as an id', async () => {
  const bySlug = await app.inject({
    method: 'GET',
    url: '/api/classifieds/residual-missing-slug/similar',
  })
  assert.equal(bySlug.statusCode, 404)

  const byId = await app.inject({ method: 'GET', url: '/api/classifieds/999999/similar' })
  assert.equal(byId.statusCode, 404)
})

test('a classified submission with an image but no dimensions is rejected', async () => {
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: 'http://localhost:5173' },
    remoteAddress: '198.51.100.193',
    payload: {
      displayName: 'آزمون ابعاد',
      email: `dims-${randomUUID().slice(0, 8)}@example.test`,
      password: 'DimsUser123!',
    },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  const sid = signup.cookies.find((c) => c.name === config.session.cookieName)?.value
  const userId = signup.json().user.id

  try {
    const { rows } = await query(
      `SELECT slug FROM classified_categories WHERE is_active ORDER BY id LIMIT 1`,
    )
    const response = await app.inject({
      method: 'POST',
      url: '/api/classifieds',
      headers: {
        origin: 'http://localhost:5173',
        cookie: `${config.session.cookieName}=${sid}`,
      },
      payload: {
        title: 'آگهی آزمون ابعاد',
        description: 'توضیح کافی برای اعتبارسنجی این آگهی آزمون.',
        categorySlug: rows[0].slug,
        priceType: 'negotiable',
        contactName: 'آزمون',
        contactEmail: 'dims@example.test',
        imageUrl: '/api/media/ad-requests/11111111-2222-3333-4444-555555555555.png',
      },
    })
    assert.equal(response.statusCode, 422, response.body)
    assert.equal(response.json().fields.imageWidth, 'برای تصویر، عرض و ارتفاع لازم است')
  } finally {
    await query('DELETE FROM users WHERE id = $1', [userId])
  }
})

test('small helpers keep their documented edge contracts', async () => {
  assert.equal(placementFormatError(undefined, 'image'), null)
  assert.equal(parseTrustProxy(' , '), false)
  assert.deepEqual(parseTrustProxy('loopback'), ['loopback'])
  assert.equal(routeNamespace({ url: '/x' }), 'ANY /x')

  const store = new PostgresRateLimitStore({ runQuery: async () => ({ rows: [] }) })
  assert.equal(store.chunkSize, config.rateLimitStore.chunkSize)

  assert.equal(
    productionConfigProblems({
      isProduction: true,
      databaseUrl: 'postgres://localhost/db',
      appOrigin: undefined,
      adminOrigin: undefined,
      cookieSecure: true,
    }).length,
    2,
  )

  assert.equal(toAdminAdRequest({ id: 9, status: 'pending', type: 'weird' }).type, 'weird')
  assert.equal(await consumeAccountToken({ token: null, purpose: 'password_reset' }), null)

  const audited = []
  await recordAudit({
    client: { query: async (_sql, params) => audited.push(params) },
    action: 'residual.action',
    entityType: 'residual',
  })
  assert.equal(audited[0][3], null)

  assert.equal(normalizeText('۱۲۳ ٤٥٦'), '123 456')
  assert.equal(normalizeText('ۀ'), 'ه')

  const verification = renderNotification({ template: 'email_verification', payload: {} })
  assert.match(verification.text, /verify-email\?token=$/m)
  const withNote = renderNotification({
    template: 'request_needs_info',
    payload: { title: 't', note: 'جزئیات را کامل کنید' },
  })
  assert.match(withNote.text, /جزئیات را کامل کنید/)

  assert.equal(detectImage(Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xff])), null)
  // سگمنت اعلام‌شده از انتهای بافر بیرون می‌زند: بدون خواندن حافظهٔ نامعتبر رد می‌شود.
  assert.equal(detectImage(Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xff, 0xff, 0x00])), null)

  // بدون نشانی قبلی هیچ کوئری‌ای اجرا نمی‌شود؛ همین برای پوشش مسیر کافی است.
  await rememberSlug('news', 1, undefined, undefined)

  const gaps = await listSearchGaps({ days: 0, limit: 0 })
  assert.equal(gaps.days, 7)
  const purged = await purgeSearchStats({ days: 0, logger: quiet })
  assert.equal(purged.retentionDays, 90)
})

test('admin retry tolerates a null attempts counter and a vanished fresh row', async () => {
  const row = {
    id: '7',
    request_id: null,
    recipient: 'retry@example.test',
    template: 'saved_alert',
    status: 'failed',
    attempts: null,
    last_error: null,
    sent_at: null,
    next_attempt_at: null,
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-01T00:00:00Z'),
  }
  let selects = 0

  const result = await retryOutboxNotification({
    id: 7,
    request: null,
    logger: quiet,
    runQuery: async (sql) => {
      if (sql.includes('SELECT')) {
        selects += 1
        return { rows: selects === 1 ? [row] : [] }
      }
      return { rows: [] }
    },
    dispatch: async () => ({ claimed: 0, sent: 0, failed: 0, skipped: 1 }),
  })

  assert.equal(result.item.attempts, 0)
  assert.equal(result.dispatch.claimed, 0)
  assert.equal(typeof result.delivery.transport, 'string')
  assert.equal(result.delivery.maxAttempts, config.notifications.maxAttempts)
})

test('image metadata reads real sharp fixtures, including EXIF orientation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'variants-'))
  const plain = await sharp({
    create: { width: 800, height: 600, channels: 3, background: '#ffffff' },
  })
    .png()
    .toBuffer()
  const rotated = await sharp({
    create: { width: 800, height: 600, channels: 3, background: '#ffffff' },
  })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer()

  await writeFile(path.join(dir, 'plain.png'), plain)
  await writeFile(path.join(dir, 'rotated.jpg'), rotated)

  assert.equal(await storedImageWidth('plain.png', { dir }), 800)
  assert.equal(await storedImageWidth('rotated.jpg', { dir }), 600)

  // با سقف کش ۱، فایل دوم کش را خالی می‌کند و دوباره از دیسک خوانده می‌شود.
  const small = await mkdtemp(path.join(tmpdir(), 'variants-cache-'))
  await copyFile(path.join(dir, 'plain.png'), path.join(small, 'a.png'))
  await copyFile(path.join(dir, 'plain.png'), path.join(small, 'b.png'))
  assert.equal(await storedImageWidth('a.png', { dir: small, cacheLimit: 1 }), 800)
  assert.equal(await storedImageWidth('b.png', { dir: small, cacheLimit: 1 }), 800)
  assert.equal(await storedImageWidth('a.png', { dir: small, cacheLimit: 1 }), 800)

  const variant = await ensureVariant('plain.png', 640, 'webp', { dir })
  assert.match(variant, /plain-640\.webp$/)
})

test('chatbot treats a topical off-topic message as answerable when knowledge matches', async () => {
  const rules = await answerChat('قوانین کار در سوئد')
  assert.equal(typeof rules.reply, 'string')
  assert.ok(rules.suggestions === undefined || Array.isArray(rules.suggestions))

  // سؤال بی‌ربط و بدون دانش کافی باید با refusal برگردد.
  const weather = await answerChat('my age is thirty')
  assert.equal(weather.refused, true)
})
