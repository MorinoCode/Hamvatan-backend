import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// لینک گزارش آگهی‌دهنده: توکن هش‌شده، انقضا، خروجی JSON و صفحه HTML.
// نام کمپین عمداً کاراکتر HTML دارد تا escape واقعی بررسی شود.

const runId = randomUUID().slice(0, 8)
const token = randomBytes(24).toString('hex')
const hash = createHash('sha256').update(token).digest('hex')
const expiredToken = randomBytes(24).toString('hex')

let app
let advertiserId
let campaignId

before(async () => {
  app = await buildApp({ logger: false })
  const advertiser = await query(
    'INSERT INTO advertisers (name, contact_email) VALUES ($1, $2) RETURNING id',
    [`Report <Advertiser> ${runId}`, `report-${runId}@example.test`],
  )
  advertiserId = advertiser.rows[0].id
  const campaign = await query(
    `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at)
     VALUES ($1, $2, 'active', now() - interval '2 days', now() + interval '2 days')
     RETURNING id`,
    [advertiserId, `Report <script> ${runId}`],
  )
  campaignId = campaign.rows[0].id

  const placement = await query('SELECT id FROM ad_placements ORDER BY id LIMIT 1')
  const creative = await query(
    `INSERT INTO ad_creatives (campaign_id, type, title, is_active)
     VALUES ($1, 'banner', $2, true) RETURNING id`,
    [campaignId, `Report creative ${runId}`],
  )
  await query(
    `INSERT INTO ad_stats_daily (day, campaign_id, creative_id, placement_id, impressions, clicks)
     VALUES (current_date, $1, $2, $3, 100, 5)
     ON CONFLICT (day, creative_id, placement_id)
     DO UPDATE SET impressions = EXCLUDED.impressions, clicks = EXCLUDED.clicks`,
    [campaignId, creative.rows[0].id, placement.rows[0].id],
  )

  await query(
    `INSERT INTO ad_report_links (token_hash, campaign_id, days, expires_at)
     VALUES ($1, $2, 7, now() + interval '1 day')`,
    [hash, campaignId],
  )
  await query(
    `INSERT INTO ad_report_links (token_hash, campaign_id, days, expires_at)
     VALUES ($1, $2, 7, now() - interval '1 day')`,
    [createHash('sha256').update(expiredToken).digest('hex'), campaignId],
  )
})

after(async () => {
  await query('DELETE FROM ad_report_links WHERE campaign_id = $1', [campaignId])
  await query('DELETE FROM ad_stats_daily WHERE campaign_id = $1', [campaignId])
  await query('DELETE FROM ad_creatives WHERE campaign_id = $1', [campaignId])
  await query('DELETE FROM ad_campaigns WHERE id = $1', [campaignId])
  await query('DELETE FROM advertisers WHERE id = $1', [advertiserId])
  await app.close()
  await closePool()
})

test('a valid token returns JSON totals and series', async () => {
  const response = await app.inject({
    method: 'GET',
    url: `/api/ad-reports/${token}`,
    remoteAddress: '203.0.113.240',
  })
  assert.equal(response.statusCode, 200, response.body)
  const body = response.json()
  assert.equal(body.days, 7)
  assert.equal(body.totals.impressions, 100)
  assert.equal(body.totals.clicks, 5)
  assert.equal(body.totals.ctr, 5)
  assert.equal(body.series.length, 1)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.headers['x-robots-tag'], 'noindex, nofollow')
})

test('a browser request gets escaped HTML with no script injection', async () => {
  const response = await app.inject({
    method: 'GET',
    url: `/api/ad-reports/${token}`,
    headers: { accept: 'text/html' },
    remoteAddress: '203.0.113.241',
  })
  assert.equal(response.statusCode, 200)
  assert.match(response.headers['content-type'], /text\/html/)
  assert.match(response.body, /<!doctype html>/)
  assert.ok(!response.body.includes('<script>'))
  assert.match(response.body, /&lt;script&gt;/)
  assert.match(response.body, /100/)
  assert.match(response.body, /5%/)
})

test('unknown, malformed and expired tokens are rejected with the right status', async () => {
  const unknown = await app.inject({
    method: 'GET',
    url: `/api/ad-reports/${'a'.repeat(48)}`,
    remoteAddress: '203.0.113.242',
  })
  assert.equal(unknown.statusCode, 404)
  assert.equal(unknown.json().code, 'not_found')

  const malformed = await app.inject({
    method: 'GET',
    url: '/api/ad-reports/not-a-token',
    remoteAddress: '203.0.113.243',
  })
  assert.equal(malformed.statusCode, 422)
  assert.equal(malformed.json().code, 'invalid_query')

  const expired = await app.inject({
    method: 'GET',
    url: `/api/ad-reports/${expiredToken}`,
    remoteAddress: '203.0.113.244',
  })
  assert.equal(expired.statusCode, 410)
  assert.equal(expired.json().code, 'link_expired')
})
