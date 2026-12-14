import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { runPartitionMaintenance, runDueJobs, startScheduler, syncSchedules } from '../src/lib/scheduler.js'
import { config } from '../src/config.js'

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `p3zero-${runId}@example.test`
const PASSWORD = 'P3ZeroPass123'
const BULK = 45_001

let app
let cookie
let placementCode = 'article-bottom'
let categoryId = null
const created = { advertisers: [], campaigns: [], ads: [] }

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, headers = {}, auth = true } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(auth !== false && cookie ? { cookie } : {}),
      ...headers,
    },
    remoteAddress: '203.0.113.210',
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

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.211',
    payload: { displayName: `P3Zero ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)
  placementCode = (
    await query(
      "SELECT code FROM ad_placements WHERE is_active AND 'text_link' = ANY(allowed_types) ORDER BY id LIMIT 1",
    )
  ).rows[0]?.code ?? placementCode
  categoryId = (await query('SELECT id FROM news_categories ORDER BY id LIMIT 1')).rows[0]?.id ?? null
})

after(async () => {
  await query("DELETE FROM companies WHERE slug LIKE $1", [`z-${runId}-%`])
  await query('DELETE FROM news_articles WHERE slug = $1', [`p3zero-${runId}-news`])
  if (created.campaigns.length) {
    await query('DELETE FROM ad_stats_daily WHERE campaign_id = ANY($1::bigint[])', [created.campaigns])
    await query('UPDATE ad_creatives SET deleted_at = now() WHERE campaign_id = ANY($1::bigint[])', [
      created.campaigns,
    ])
    await query('DELETE FROM ad_campaigns WHERE id = ANY($1::bigint[])', [created.campaigns])
  }
  if (created.advertisers.length) {
    await query('DELETE FROM advertisers WHERE id = ANY($1::bigint[])', [created.advertisers])
  }
  await query('DELETE FROM scheduled_jobs WHERE name = $1', [`p3zero-${runId}`])
  await query('DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE email = $1)', [EMAIL])
  await query('DELETE FROM users WHERE email = $1', [EMAIL])
  await app?.close()
  await closePool()
})

async function adFixture({ priority = 0 } = {}) {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `P3Zero ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  created.advertisers.push(advertiser.body.id)

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `P3Zero ${runId}`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
      budgetTotal: 100,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  created.campaigns.push(campaign.body.id)

  const ad = await api('POST', '/admin/ads', {
    body: {
      campaignId: campaign.body.id,
      type: 'text-link',
      title: `P3Zero ${runId} ad`,
      description: 'توضیح',
      targetUrl: `https://example.test/${runId}`,
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      priority,
      placementCodes: [placementCode],
      isActive: true,
      // در اجرای کامل، ظرفیت جایگاه‌ها از تست‌های قبلی پر است؛ آگهی از صف
      // مستقیماً به جایگاه وصل می‌شود تا تست به وضعیت ظرفیت وابسته نباشد.
      queue: true,
    },
  })
  assert.equal(ad.status, 201, JSON.stringify(ad.body))
  created.ads.push(ad.body.id)
  await query(
    `INSERT INTO ad_creative_placements (creative_id, placement_id)
     SELECT $1, id FROM ad_placements WHERE code = $2
     ON CONFLICT DO NOTHING`,
    [ad.body.id, placementCode],
  )
  return ad.body
}

test('ad request accepts a blank image url and an uploaded media path', async () => {
  const blank = await api('POST', '/api/ad-requests', {
    auth: false,
    body: {
      advertiserName: `P3Zero ${runId} blank`,
      contactName: 'آزمون',
      contactEmail: `p3zero-blank-${runId}@example.test`,
      placementCode,
      type: 'text-link',
      title: `P3Zero ${runId} blank`,
      imageUrl: '   ',
      imageWidth: null,
      imageHeight: null,
      targetUrl: `https://example.test/${runId}/blank`,
    },
  })
  assert.equal(blank.status, 201, JSON.stringify(blank.body))

  const uploaded = await api('POST', '/api/ad-requests', {
    auth: false,
    body: {
      advertiserName: `P3Zero ${runId} upload`,
      contactName: 'آزمون',
      contactEmail: `p3zero-upload-${runId}@example.test`,
      placementCode,
      type: 'banner',
      title: `P3Zero ${runId} upload`,
      imageUrl: `/api/media/ad-requests/${randomUUID()}.png`,
      imageWidth: 300,
      imageHeight: 250,
      targetUrl: `https://example.test/${runId}/upload`,
    },
  })
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body))

  const { rows } = await query(
    'SELECT image_url FROM ad_requests WHERE id = ANY($1::bigint[]) ORDER BY id',
    [[blank.body.id, uploaded.body.id]],
  )
  assert.equal(rows[0].image_url, null)
  assert.match(rows[1].image_url, /^\/api\/media\/ad-requests\//)
  await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [[blank.body.id, uploaded.body.id]])
})

test('ad board serves a placement with a live creative and stores the referer path', async () => {
  // اولویت بالا تضمین می‌کند در سقف جایگاه، همین آگهی به صفحه برسد.
  const ad = await adFixture({ priority: 10 })

  const board = await api('GET', `/api/ads?placement=${placementCode}`, { auth: false })
  assert.equal(board.status, 200, JSON.stringify(board.body))
  assert.ok(Array.isArray(board.body))
  assert.ok(
    board.body.some((row) => String(row.id) === String(ad.id)),
    JSON.stringify(board.body).slice(0, 300),
  )

  const foreign = await api('POST', '/api/ads/impressions', {
    auth: false,
    body: { adId: ad.id, placement: placementCode },
    headers: { referer: 'https://evil.test/page?x=1' },
  })
  assert.equal(foreign.status, 200, JSON.stringify(foreign.body))
  assert.equal(foreign.body.recorded, true)

  const local = await api('POST', '/api/ads/clicks', {
    auth: false,
    body: { adId: ad.id, placement: placementCode },
    headers: { referer: `${ORIGIN}/jobs/1?from=home` },
  })
  assert.equal(local.status, 200, JSON.stringify(local.body))

  const stored = await query(
    'SELECT kind, path FROM (SELECT \'impression\' AS kind, path FROM ad_impressions WHERE creative_id = $1 UNION ALL SELECT \'click\', path FROM ad_clicks WHERE creative_id = $1) t ORDER BY kind',
    [ad.id],
  )
  const byKind = Object.fromEntries(stored.rows.map((row) => [row.kind, row.path]))
  assert.equal(byKind.impression, null)
  assert.equal(byKind.click, '/jobs/1?from=home')
})

test('job similar endpoint resolves both numeric ids and slugs', async () => {
  const byId = await api('GET', '/api/jobs/987654321/similar', { auth: false })
  assert.equal(byId.status, 404, JSON.stringify(byId.body))
  const bySlug = await api('GET', `/api/jobs/no-such-${runId}/similar`, { auth: false })
  assert.equal(bySlug.status, 404, JSON.stringify(bySlug.body))
})

test('sitemap businesses reports null lastmod, trims category names and marks truncation', async () => {
  // دستهٔ بدون خبر منتشرشده در نقشه نمی‌آید؛ یک خبر منتشرشدهٔ واقعی می‌سازیم.
  assert.ok(categoryId, 'a news category is required')
  await query(
    `INSERT INTO news_articles (slug, title, summary, body, category_id, status, published_at)
     VALUES ($1, $2, 'خلاصه', 'متن خبر برای آزمون نقشه سایت.', $3, 'published', now())`,
    [`p3zero-${runId}-news`, `P3Zero ${runId}`, categoryId],
  )
  await query('UPDATE news_categories SET name_fa = $1 WHERE id = $2', [`  ${runId} دسته  `, categoryId])
  const storedName = await query('SELECT name_fa FROM news_categories WHERE id = $1', [categoryId])
  assert.match(storedName.rows[0].name_fa, /^\s+/, 'the stored name keeps its padding so trim is observable')

  await query(
    `INSERT INTO companies (name, slug, is_published, published_at)
     SELECT $1 || g, 'z-${runId}-' || g, true, NULL
       FROM generate_series(1, $2) g`,
    [`P3Zero ${runId} `, BULK],
  )

  const businesses = await api('GET', '/api/sitemap/businesses', { auth: false })
  assert.equal(businesses.status, 200)
  assert.equal(businesses.body.truncated, true)
  assert.equal(businesses.body.count, 45_000)
  assert.ok(businesses.body.items.length <= 45_000)
  assert.ok(businesses.body.items.every((item) => item.lastmod === null))
  assert.match(String(businesses.headers['cache-control']), /max-age=600/)

  const categories = await api('GET', '/api/sitemap/news-categories', { auth: false })
  assert.equal(categories.status, 200)
  const { rows: categoryRows } = await query('SELECT slug FROM news_categories WHERE id = $1', [categoryId])
  const ours = categories.body.items.find((item) => item.slug === categoryRows[0].slug)
  assert.ok(ours, 'the published category must appear in the sitemap')
  assert.equal(ours.name, `${runId} دسته`)
})

test('partition maintenance returns arrays and a failing job records its message', async () => {
  const maintenance = await runPartitionMaintenance({ logger: {} })
  assert.ok(Array.isArray(maintenance.dropped))
  assert.ok(Array.isArray(maintenance.skippedUnrolled))
  assert.equal(typeof maintenance.created, 'number')

  const name = `p3zero-${runId}`
  const jobs = [
    {
      name,
      intervalMs: 60_000,
      handler: () => {
        throw 'boom' // رشته، نه Error: پیام باید از String(error) بیاید
      },
    },
  ]
  await syncSchedules(jobs)
  await query('UPDATE scheduled_jobs SET next_run_at = now() WHERE name = $1', [name])
  const results = await runDueJobs({ jobs, workerId: `p3zero-${runId}`, logger: {} })
  const failed = results.find((row) => row.name === name)
  assert.ok(failed, JSON.stringify(results))
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, 'boom')

  const stored = await query('SELECT last_status, last_error FROM scheduled_jobs WHERE name = $1', [name])
  assert.equal(stored.rows[0].last_status, 'failed')
  assert.equal(stored.rows[0].last_error, 'boom')
})

test('startScheduler serialises ticks and stops while a tick is running', async () => {
  const jobs = []
  const scheduler = startScheduler({ jobs, tickMs: 60_000, logger: {}, workerId: `p3zero-${runId}` })
  // دو tick هم‌زمان: دومی همان اجرای در جریان را به اشتراک می‌گذارد.
  const [first, second] = await Promise.all([scheduler.tick(), scheduler.tick()])
  assert.deepEqual(second, first)
  // stop در حالی که tick هنوز در حال اجراست: باید منتظر بماند و بدون خطا تمام شود.
  const inFlight = startScheduler({ jobs, tickMs: 60_000, logger: {}, workerId: `p3zero-${runId}` })
  void inFlight.tick()
  await inFlight.stop()
  assert.deepEqual(await inFlight.tick(), [], 'a stopped scheduler must not run again')

  const idle = startScheduler({ jobs, tickMs: 60_000, logger: {}, workerId: `p3zero-${runId}` })
  await idle.tick()
  await idle.stop()
  assert.ok(config.maintenance.schedulerTickMs > 0)

  // interval نامعتبر، insert تقویم را در DB می‌شکند؛ tick باید خطا را ببلعد و [] بدهد.
  const broken = startScheduler({
    jobs: [{ name: `p3zero-bad-${runId}`, intervalMs: Number.NaN, handler: () => {} }],
    tickMs: 60_000,
    logger: {},
    workerId: `p3zero-${runId}`,
  })
  assert.deepEqual(await broken.tick(), [])
  await broken.stop()
})
