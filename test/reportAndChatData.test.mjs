import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { answerChat } from '../src/lib/chatbot/answer.js'

// مسیرهایی که فقط با «دادهٔ واقعی» اجرا می‌شوند: گزارش تبلیغات (سری روزانه،
// کمپین/کریتیو/جایگاه با رویداد) و پاسخ شمارشی چت‌بات در سه زبان. روی دیتابیس
// تازه این داده‌ها وجود ندارند، پس همین تست آن‌ها را می‌سازد؛ هیچ وابستگی به
// کلاستر توسعه یا دادهٔ قبلی نیست.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `report-admin-${runId}@example.test`
const PASSWORD = 'ReportAdmin123'
const PLACEMENT_CODE = `report-${runId}`
const CAMPAIGN_NAME = `Report campaign ${runId}`
const NEWS_SLUG = `chat-news-${runId}`

let app
let adminId
let adminCookie
let advertiserId
let campaignId
let creativeId
let placementId

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, cookie = adminCookie } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.90',
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })
  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed, headers: response.headers, text: response.body }
}

async function postAdEvent(kind, ip) {
  return app.inject({
    method: 'POST',
    url: `/api/ads/${kind === 'click' ? 'clicks' : 'impressions'}`,
    headers: { origin: ORIGIN },
    remoteAddress: ip,
    payload: { adId: String(creativeId) },
  })
}

before(async () => {
  app = await buildApp({ logger: false })

  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.91',
    payload: { displayName: `Report ${runId}`, email: ADMIN_EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  adminCookie = cookieOf(signup)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [ADMIN_EMAIL])
  const user = await query('SELECT id FROM users WHERE email = $1', [ADMIN_EMAIL])
  adminId = user.rows[0].id

  const advertiser = await query(
    'INSERT INTO advertisers (name, contact_email) VALUES ($1, $2) RETURNING id',
    [`Report advertiser ${runId}`, `adv-${runId}@example.test`],
  )
  advertiserId = advertiser.rows[0].id

  const campaign = await query(
    `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at)
     VALUES ($1, $2, 'active', now() - interval '1 hour', now() + interval '1 day')
     RETURNING id`,
    [advertiserId, CAMPAIGN_NAME],
  )
  campaignId = campaign.rows[0].id

  const creative = await query(
    `INSERT INTO ad_creatives (campaign_id, type, title, target_url)
     VALUES ($1, 'text_link', $2, 'https://example.test/report') RETURNING id`,
    [campaignId, `Report creative ${runId}`],
  )
  creativeId = creative.rows[0].id

  const placement = await query(
    `INSERT INTO ad_placements (code, label_fa, max_items, is_active)
     VALUES ($1, $2, 5, true) RETURNING id`,
    [PLACEMENT_CODE, `جایگاه گزارش ${runId}`],
  )
  placementId = placement.rows[0].id

  await query(
    'INSERT INTO ad_creative_placements (creative_id, placement_id) VALUES ($1, $2)',
    [creativeId, placementId],
  )

  // دو نمایش از دو IP و یک کلیک: سری روزانه، جمع کمپین/کریتیو/جایگاه و CTR
  // همه با دادهٔ واقعی ساخته می‌شوند.
  const firstImpression = await postAdEvent('impression', '203.0.113.92')
  assert.equal(firstImpression.statusCode, 200, firstImpression.body)
  assert.equal(firstImpression.json().recorded, true, firstImpression.body)
  assert.equal((await postAdEvent('impression', '203.0.113.93')).statusCode, 200)
  assert.equal((await postAdEvent('click', '203.0.113.92')).statusCode, 200)

  // گزارش از جدول روزانهٔ rollup می‌خواند و rollup فقط روزهای کامل‌شده (تا دیروز)
  // را می‌سازد؛ پس همان ردیف تجمیعی را برای دیروز می‌نویسیم.
  await query(
    `INSERT INTO ad_stats_daily (day, creative_id, campaign_id, placement_id, impressions, clicks)
     VALUES (current_date - 1, $1, $2, $3, 5, 2)
     ON CONFLICT (day, creative_id, placement_id) DO UPDATE SET impressions = 5, clicks = 2`,
    [creativeId, campaignId, placementId],
  )

  const session = await query(
    'SELECT id FROM user_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
    [adminId],
  )
  await query("UPDATE user_sessions SET step_up_until = now() + interval '5 minutes' WHERE id = $1", [
    session.rows[0].id,
  ])

  await query(
    `INSERT INTO news_articles (slug, category_id, title, summary, body, status, published_at)
     VALUES ($1, (SELECT id FROM news_categories ORDER BY id LIMIT 1), $2, 'خلاصه', 'متن خبر', 'published', now())`,
    [NEWS_SLUG, `خبر آزمون ${runId}`],
  )
})

after(async () => {
  await query('DELETE FROM news_articles WHERE slug = $1', [NEWS_SLUG])
  await query('DELETE FROM ad_stats_daily WHERE creative_id = $1', [creativeId])
  await query('DELETE FROM ad_impressions WHERE creative_id = $1', [creativeId])
  await query('DELETE FROM ad_clicks WHERE creative_id = $1', [creativeId])
  await query('DELETE FROM ad_event_integrity WHERE campaign_id = $1', [campaignId])
  await query('DELETE FROM ad_creative_placements WHERE creative_id = $1', [creativeId])
  await query('DELETE FROM ad_creatives WHERE id = $1', [creativeId])
  await query('DELETE FROM ad_campaigns WHERE id = $1', [campaignId])
  await query('DELETE FROM advertisers WHERE id = $1', [advertiserId])
  await query('DELETE FROM ad_placements WHERE id = $1', [placementId])
  await app.close()
  await closePool()
})

test('ad report exposes series, campaigns, placements and creatives with real events', async () => {
  const report = await api('GET', '/admin/reports/ads')
  assert.equal(report.status, 200)
  assert.ok(report.body.totals.impressions >= 5)
  assert.ok(report.body.totals.clicks >= 2)
  assert.ok(report.body.totals.ctr > 0)
  assert.ok(report.body.series.some((row) => row.impressions >= 5))

  const campaign = report.body.campaigns.find((row) => row.id === String(campaignId))
  assert.ok(campaign)
  assert.ok(campaign.ctr >= 0)
  assert.equal(campaign.suspicious, false)

  const creative = report.body.creatives.find((row) => row.id === String(creativeId))
  assert.ok(creative)
  assert.equal(creative.type, 'text-link')

  const placement = report.body.placements.find((row) => row.code === PLACEMENT_CODE)
  assert.ok(placement)
  assert.ok(placement.impressions >= 5)

  const csv = await api('GET', '/admin/reports/ads/export.csv')
  assert.equal(csv.status, 200)
  assert.ok(csv.text.includes(CAMPAIGN_NAME), 'CSV includes the campaign row')

  // تقویم جایگاه: هر کمپین فعال یک نوار روی جایگاه خودش دارد.
  const today = new Date().toISOString().slice(0, 10)
  const until = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10)
  const calendar = await api('GET', `/admin/placements/calendar?from=${today}&to=${until}`)
  assert.equal(calendar.status, 200)
  const bar = calendar.body.placements.find((item) => item.code === PLACEMENT_CODE)
  assert.ok(bar)
  assert.ok(bar.bars.some((item) => item.campaignId === String(campaignId)))
})

test('chatbot count answers render localized numbers for fa, sv and en', async () => {
  const fa = await answerChat('چند آگهی کاری دارید؟')
  assert.equal(fa.intent, 'jobs')
  assert.match(fa.reply, /[0-9۰-۹]/)

  const sv = await answerChat('hur många jobb finns det på sajten?')
  assert.equal(sv.language, 'sv')
  assert.match(sv.reply, /\d/)

  const en = await answerChat('how many jobs are there on the site?')
  assert.equal(en.language, 'en')
  assert.match(en.reply, /\d/)

  // پرسش اخبار؛ اگر دانش سایت این پرسش را به بخش اخبار نگاشت کند، مسیر
  // latestNews هم با خبر منتشرشدهٔ همین تست اجرا می‌شود.
  const news = await answerChat('آخرین اخبار منتشرشده چیست؟')
  assert.equal(typeof news.reply, 'string')
  assert.ok(news.reply.length > 0)
})
