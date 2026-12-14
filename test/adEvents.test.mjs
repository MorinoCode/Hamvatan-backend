import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'

const { buildApp } = await import('../src/app.js')
const { config } = await import('../src/config.js')
const { closePool, query } = await import('../src/db/pool.js')
const { collectMetrics } = await import('../src/lib/metrics.js')

const ORIGIN = 'http://localhost:5173'
const placementCode = 'events-test-placement'
let app
let advertiserId
let campaignId
let creativeId

function post(kind, ip) {
  return app.inject({
    method: 'POST',
    url: `/api/ads/${kind === 'click' ? 'clicks' : 'impressions'}`,
    headers: { origin: ORIGIN },
    remoteAddress: ip,
    payload: { adId: String(creativeId) },
  })
}

async function eventCount(table) {
  const { rows } = await query(
    `SELECT count(*)::int AS count FROM ${table} WHERE creative_id = $1`,
    [creativeId],
  )
  return rows[0].count
}

before(async () => {
  app = await buildApp({ logger: false })

  const { rows: advertiser } = await query(
    "INSERT INTO advertisers (name) VALUES ('آزمون یکپارچگی') RETURNING id",
  )
  advertiserId = advertiser[0].id

  const { rows: campaign } = await query(
    `INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at)
     VALUES ($1, 'کمپین آزمون', 'active', now() - interval '1 hour', now() + interval '1 day')
     RETURNING id`,
    [advertiserId],
  )
  campaignId = campaign[0].id

  const { rows: placement } = await query(
    `INSERT INTO ad_placements (code, label_fa, max_items)
     VALUES ($1, 'جایگاه آزمون', 1)
     ON CONFLICT (code) DO UPDATE SET is_active = true
     RETURNING id`,
    [placementCode],
  )

  const { rows: creative } = await query(
    `INSERT INTO ad_creatives (campaign_id, type, title, target_url)
     VALUES ($1, 'text_link', 'آگهی آزمون', 'https://example.test/ad')
     RETURNING id`,
    [campaignId],
  )
  creativeId = creative[0].id

  await query(
    'INSERT INTO ad_creative_placements (creative_id, placement_id) VALUES ($1, $2)',
    [creativeId, placement[0].id],
  )
})

after(async () => {
  await query('DELETE FROM ad_event_integrity WHERE campaign_id = $1', [campaignId])
  await query('DELETE FROM ad_campaigns WHERE id = $1', [campaignId])
  await query('DELETE FROM advertisers WHERE id = $1', [advertiserId])
  await query('DELETE FROM ad_placements WHERE code = $1', [placementCode])
  await app.close()
  await closePool()
})

test('ارسال تکراری همان بازدید در پنجره‌ی dedupe یک رویداد می‌شود', async () => {
  const first = await post('impression', '203.0.113.21')
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.json().recorded, true)

  const second = await post('impression', '203.0.113.21')
  assert.equal(second.statusCode, 200)
  assert.equal(second.json().recorded, false)
  assert.equal(second.json().deduped, true)

  // کلیک و نمایش جدا شمرده می‌شوند (نوع در کلید است).
  const click = await post('click', '203.0.113.21')
  assert.equal(click.json().recorded, true)

  // IP دیگر یعنی بازدید دیگر.
  const otherIp = await post('impression', '203.0.113.22')
  assert.equal(otherIp.json().recorded, true)

  assert.equal(await eventCount('ad_impressions'), 2)
  assert.equal(await eventCount('ad_clicks'), 1)

  const { rows } = await query(
    'SELECT deduped FROM ad_event_integrity WHERE campaign_id = $1 AND day = current_date',
    [campaignId],
  )
  assert.equal(Number(rows[0].deduped), 1, 'رویداد تکراری در rollup شمرده می‌شود')

  const snapshot = collectMetrics()
  const deduped = snapshot.adEventsSuppressed.find((item) => item.reason === 'deduped')
  assert.ok(deduped && deduped.count >= 1)

  // پنجره‌ی طولانی‌تر از تنظیم، ردیف را دوباره رزرو می‌کند.
  await query(
    `UPDATE ad_event_dedupe SET expires_at = now() - interval '1 minute'
      WHERE dedupe_key IS NOT NULL`,
  )
  const afterExpiry = await post('impression', '203.0.113.21')
  assert.equal(afterExpiry.json().recorded, true)
})

test('یک شکست موقت درج رویداد با ساخت پارتیشن دوباره تلاش می‌شود', async () => {
  await query('DROP SEQUENCE IF EXISTS fault_event_seq')
  await query('CREATE SEQUENCE fault_event_seq START 1')
  await query(
    `CREATE OR REPLACE FUNCTION fault_ad_event() RETURNS trigger AS $$
       BEGIN
         IF nextval('fault_event_seq') = 1 THEN
           RAISE EXCEPTION 'forced event failure';
         END IF;
         RETURN NEW;
       END;
     $$ LANGUAGE plpgsql`,
  )
  await query(
    'CREATE TRIGGER fault_ad_event BEFORE INSERT ON ad_impressions FOR EACH ROW EXECUTE FUNCTION fault_ad_event()',
  )
  try {
    const before = await eventCount('ad_impressions')
    const response = await post('impression', '203.0.113.249')
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(response.json().recorded, true)
    assert.equal(await eventCount('ad_impressions'), before + 1)
  } finally {
    await query('DROP TRIGGER IF EXISTS fault_ad_event ON ad_impressions')
    await query('DROP FUNCTION IF EXISTS fault_ad_event()')
    await query('DROP SEQUENCE IF EXISTS fault_event_seq')
  }
})

test('بالای سقف روزانه کمپین ثبت نمی‌شود و به‌عنوان ناهنجاری شمرده می‌شود', async () => {
  const cap = config.ads.eventDailyCapPerCampaign
  assert.ok(cap > 0)

  // سقف را با پر کردن جدول شبیه‌سازی می‌کنیم تا هزاران درخواست لازم نباشد.
  const used = await query(
    `SELECT (SELECT count(*)::int FROM ad_impressions WHERE creative_id = $1)
          + (SELECT count(*)::int FROM ad_clicks WHERE creative_id = $1) AS count`,
    [creativeId],
  )
  const alreadyUsed = used.rows[0].count
  await query(
    `INSERT INTO ad_impressions (creative_id, campaign_id, placement_id, advertiser_id, path)
     SELECT $1, $2, p.id, $3, '/primer'
       FROM ad_placements p
       CROSS JOIN generate_series(1, $5)
      WHERE p.code = $4`,
    [creativeId, campaignId, advertiserId, placementCode, Math.max(0, cap - alreadyUsed)],
  )


  const overCap = await post('impression', '203.0.113.30')
  assert.equal(overCap.statusCode, 200)
  assert.equal(overCap.json().recorded, false)
  assert.equal(overCap.json().suppressed, 'daily_cap')

  const { rows } = await query(
    'SELECT capped FROM ad_event_integrity WHERE campaign_id = $1 AND day = current_date',
    [campaignId],
  )
  assert.equal(Number(rows[0].capped), 1)
})
