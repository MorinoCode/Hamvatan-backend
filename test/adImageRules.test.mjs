import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// گیت کیفیت تصویر: قواعد نسبت/ابعاد از جدول `ad_placement_image_rules` می‌آید
// (تنها منبع مشترک پنل و سرور) و در سه مسیر نوشتن اعمال می‌شود:
//   • تأیید درخواست تبلیغ
//   • ساخت آگهی در پنل
//   • ویرایش آگهی، فقط وقتی تصویر/قالب/جایگاه عوض شود (legacy grandfathering)
//
// این تست هم رد شدن با پیام مشخص (جایگاه + قاعده + مقدار واقعی) را می‌سنجد و
// هم پذیرش تصویر منطبق، هم‌خوانی API جایگاه‌ها (منبع پنل) با دیتابیس، و اینکه
// آگهی قدیمیِ ناسازگار با ویرایش نامرتبط خاموش/مسدود نمی‌شود.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `image-rules-admin-${runId}@example.test`
const PASSWORD = 'ImageRulesPass123'

let app
let cookie
let placementIds
const created = { advertisers: [], campaigns: [], ads: [], requests: [] }

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, auth = true } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(auth && cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.190',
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

async function createCampaign() {
  const advertiser = await api('POST', '/admin/advertisers', {
    body: { name: `ImageRules ${runId}`, contactEmail: null, websiteUrl: null },
  })
  assert.equal(advertiser.status, 201, JSON.stringify(advertiser.body))
  created.advertisers.push(advertiser.body.id)

  const campaign = await api('POST', '/admin/campaigns', {
    body: {
      advertiserId: advertiser.body.id,
      name: `ImageRules ${runId}`,
      status: 'active',
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 20 * 86_400_000).toISOString(),
      budgetTotal: 1000,
    },
  })
  assert.equal(campaign.status, 201, JSON.stringify(campaign.body))
  created.campaigns.push(campaign.body.id)
  return campaign.body
}

async function submitRequest({ placementCode, type, width, height, title }) {
  const response = await api('POST', '/ad-requests', {
    auth: false,
    body: {
      advertiserName: `ImageRules ${runId}`,
      contactName: 'آزمون تصویر',
      contactEmail: `image-rules-${title}-${runId}@example.test`,
      placementCode,
      type,
      title: `ImageRules ${title} ${runId}`,
      sponsor: `ImageRules ${runId}`,
      imageUrl: 'https://example.test/banner.jpg',
      imageWidth: width,
      imageHeight: height,
      targetUrl: `https://example.test/${runId}/${title}`,
    },
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  created.requests.push(response.body.id)
  return response.body
}

before(async () => {
  app = await buildApp({ logger: false })
  await app.ready()
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.191',
    payload: { displayName: `ImageRules ${runId}`, email: EMAIL, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [EMAIL])
  cookie = cookieOf(signup)

  const { rows } = await query(
    `SELECT code, id FROM ad_placements
      WHERE code = ANY($1::text[])`,
    [['news-top', 'news-bottom', 'news-infeed', 'classifieds-infeed', 'businesses-bottom']],
  )
  placementIds = Object.fromEntries(rows.map((row) => [row.code, Number(row.id)]))
})

after(async () => {
  if (created.campaigns.length) {
    await query('DELETE FROM ad_placement_waitlist WHERE campaign_id = ANY($1::bigint[])', [
      created.campaigns,
    ])
    await query(
      'DELETE FROM ad_creative_placements WHERE creative_id IN (SELECT id FROM ad_creatives WHERE campaign_id = ANY($1::bigint[]))',
      [created.campaigns],
    )
    await query('DELETE FROM ad_creatives WHERE campaign_id = ANY($1::bigint[])', [created.campaigns])
    await query('DELETE FROM ad_campaigns WHERE id = ANY($1::bigint[])', [created.campaigns])
  }
  if (created.advertisers.length) {
    await query('DELETE FROM advertisers WHERE id = ANY($1::bigint[])', [created.advertisers])
  }
  if (created.requests.length) {
    await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [created.requests])
  }
  await closePool()
})

test('creating a banner through the panel rejects a bad ratio with a placement-specific error', async () => {
  const campaign = await createCampaign()
  const response = await api('POST', '/admin/ads', {
    body: {
      campaignId: campaign.id,
      type: 'banner',
      title: `bad ratio ${runId}`,
      sponsor: 'ImageRules',
      imageUrl: 'https://example.test/banner.jpg',
      imageWidth: 800,
      imageHeight: 400,
      targetUrl: `https://example.test/${runId}/bad`,
      priority: 0,
      placementCodes: ['news-bottom'],
      isActive: true,
    },
  })

  assert.equal(response.status, 422, JSON.stringify(response.body))
  const message = response.body.fields?.imageUrl ?? ''
  assert.match(message, /news-bottom/)
  assert.match(message, /800×400/)
  assert.match(message, /2\.00:1/)
  assert.match(message, /3\.00:1/)

  const { rows } = await query(
    "SELECT count(*)::int AS count FROM ad_creatives WHERE title = $1",
    [`bad ratio ${runId}`],
  )
  assert.equal(rows[0].count, 0, 'creative باید در گیت رد شده باشد')
})

test('creating a compliant banner still succeeds', async () => {
  const campaign = await createCampaign()
  const response = await api('POST', '/admin/ads', {
    body: {
      campaignId: campaign.id,
      type: 'banner',
      title: `good ratio ${runId}`,
      sponsor: 'ImageRules',
      imageUrl: 'https://example.test/banner.jpg',
      imageWidth: 1200,
      imageHeight: 400,
      targetUrl: `https://example.test/${runId}/good`,
      priority: 0,
      placementCodes: ['news-bottom'],
      isActive: true,
    },
  })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  created.ads.push(response.body.id)
})

test('image edits are gated, unrelated edits on a legacy creative are grandfathered', async () => {
  const campaign = await createCampaign()
  // آگهی «قدیمی»: مستقیم در DB با نسبت ناسازگار ۲:۱ ساخته می‌شود؛ شبیه ردیفی
  // که پیش از اعمال قاعده تأیید شده است.
  const { rows: legacyRows } = await query(
    `INSERT INTO ad_creatives
       (campaign_id, type, title, sponsor, image_url, image_width, image_height, is_active)
     VALUES ($1, 'banner', $2, 'ImageRules', 'https://example.test/legacy.jpg', 800, 400, true)
     RETURNING id, version`,
    [campaign.id, `legacy ${runId}`],
  )
  const legacy = legacyRows[0]
  await query('INSERT INTO ad_creative_placements (creative_id, placement_id) VALUES ($1, $2)', [
    legacy.id,
    placementIds['businesses-bottom'],
  ])

  // ویرایش نامرتبط (عنوان) نباید به‌خاطر تصویر قدیمی مسدود شود.
  const titleOnly = await api('PATCH', `/admin/ads/${legacy.id}`, {
    body: { version: Number(legacy.version), title: `legacy edited ${runId}` },
  })
  assert.equal(titleOnly.status, 200, JSON.stringify(titleOnly.body))

  // اما تغییر ابعاد تصویر باید از همان گیت رد شود.
  const imageEdit = await api('PATCH', `/admin/ads/${legacy.id}`, {
    body: {
      version: Number(titleOnly.body.version),
      imageWidth: 640,
      imageHeight: 320,
    },
  })
  assert.equal(imageEdit.status, 422, JSON.stringify(imageEdit.body))
  assert.match(imageEdit.body.fields?.imageUrl ?? '', /businesses-bottom/)

  // و ردیف قدیمی همچنان زنده و بدون تغییر تصویر است.
  const { rows: liveRows } = await query(
    'SELECT is_active, deleted_at, image_width, image_height FROM ad_creatives WHERE id = $1',
    [legacy.id],
  )
  assert.equal(liveRows[0].is_active, true)
  assert.equal(liveRows[0].deleted_at, null)
  assert.equal(liveRows[0].image_width, 800)

  // فهرست آگهی‌های پنل هم نباید به‌خاطر ردیف ناسازگار بشکند یا آن را پنهان کند.
  const listed = await api('GET', '/admin/ads')
  assert.equal(listed.status, 200, JSON.stringify(listed.body).slice(0, 200))
  assert.ok(
    (listed.body.items ?? []).some((ad) => ad.id === String(legacy.id)),
    'آگهی قدیمی باید در فهرست پنل بماند',
  )
})

test('approving a violating request is blocked; fixing the image lets it through', async () => {
  const request = await submitRequest({
    placementCode: 'news-top',
    type: 'banner',
    width: 800,
    height: 400,
    title: 'approve-bad',
  })

  const blocked = await api('POST', `/admin/ad-requests/${request.id}/approve`, {
    body: { durationDays: 15 },
  })
  assert.equal(blocked.status, 422, JSON.stringify(blocked.body))
  const message = blocked.body.fields?.imageUrl ?? ''
  assert.match(message, /news-top/)
  assert.match(message, /2\.00:1/)
  assert.match(message, /3\.00:1/)

  const { rows: stillPending } = await query('SELECT status FROM ad_requests WHERE id = $1', [
    request.id,
  ])
  assert.equal(stillPending[0].status, 'pending')

  // اپراتور تصویر را اصلاح می‌کند (از مسیر محتوا) و تأیید سبز می‌شود.
  const { rows: versionRows } = await query('SELECT version FROM ad_requests WHERE id = $1', [
    request.id,
  ])
  const content = await api('PATCH', `/admin/ad-requests/${request.id}/content`, {
    body: {
      advertiserName: `ImageRules ${runId}`,
      contactName: 'آزمون تصویر',
      contactEmail: `image-rules-approve-fixed-${runId}@example.test`,
      placementCode: 'news-top',
      type: 'banner',
      title: `ImageRules approve-fixed ${runId}`,
      imageUrl: 'https://example.test/banner.jpg',
      imageWidth: 1200,
      imageHeight: 400,
      targetUrl: `https://example.test/${runId}/fixed`,
      version: Number(versionRows[0].version),
    },
  })
  assert.equal(content.status, 200, JSON.stringify(content.body))

  const approved = await api('POST', `/admin/ad-requests/${request.id}/approve`, {
    body: { durationDays: 15 },
  })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))
  assert.equal(approved.body.status, 'approved')
  created.campaigns.push(String(approved.body.campaignId))
})

test('in-feed sponsored cards use their 16:9 card rule, not the banner rule', async () => {
  const compliant = await submitRequest({
    placementCode: 'news-infeed',
    type: 'sponsored-card',
    width: 800,
    height: 450,
    title: 'infeed-good',
  })
  const approved = await api('POST', `/admin/ad-requests/${compliant.id}/approve`, {
    body: { startsAt: new Date(Date.now() + 180 * 86_400_000).toISOString(), durationDays: 10 },
  })
  assert.equal(approved.status, 200, JSON.stringify(approved.body))
  created.campaigns.push(String(approved.body.campaignId))

  const violating = await submitRequest({
    placementCode: 'classifieds-infeed',
    type: 'sponsored-card',
    width: 1200,
    height: 400,
    title: 'infeed-bad',
  })
  const blocked = await api('POST', `/admin/ad-requests/${violating.id}/approve`, {
    body: { durationDays: 10 },
  })
  assert.equal(blocked.status, 422, JSON.stringify(blocked.body))
  const message = blocked.body.fields?.imageUrl ?? ''
  assert.match(message, /classifieds-infeed/)
  assert.match(message, /3\.00:1/)
  assert.match(message, /1\.78:1/)
})

test('one registry: DB rules cover every image-capable placement and the panel API mirrors them', async () => {
  const { rows: gaps } = await query(
    `SELECT p.code, t.type
       FROM ad_placements p
       CROSS JOIN LATERAL unnest(p.allowed_types) AS t(type)
      WHERE t.type IN ('banner', 'sponsored_card')
        AND NOT EXISTS (
          SELECT 1 FROM ad_placement_image_rules r
           WHERE r.placement_id = p.id AND r.type = t.type
        )`,
  )
  assert.deepEqual(gaps, [], 'هیچ جایگاه تصویرپذیری نباید بدون قاعده بماند')

  const placements = await api('GET', '/admin/placements')
  assert.equal(placements.status, 200)
  const byCode = Object.fromEntries(placements.body.map((item) => [item.code, item]))

  assert.deepEqual(byCode['news-top'].imageRules.banner, {
    aspectRatio: 3,
    minWidth: 600,
    minHeight: 200,
    tolerance: 0.15,
  })
  const cardRule = byCode['news-infeed'].imageRules['sponsored-card']
  assert.ok(Math.abs(cardRule.aspectRatio - 16 / 9) < 0.001, JSON.stringify(cardRule))
  assert.deepEqual(byCode['news-infeed'].imageRules.banner, byCode['news-top'].imageRules.banner)
  assert.deepEqual(byCode['news-top'].imageRules['sponsored-card'], cardRule)
  assert.deepEqual(byCode['article-bottom'].imageRules['sponsored-card'], cardRule)

  // پنل هیچ جدول موازی ندارد: همان ردیف‌های دیتابیس از این API خوانده می‌شوند.
  const { rows: dbRuleCount } = await query('SELECT count(*)::int AS count FROM ad_placement_image_rules')
  const apiRuleCount = Object.values(byCode).reduce(
    (total, placement) => total + Object.keys(placement.imageRules).length,
    0,
  )
  assert.equal(apiRuleCount, dbRuleCount[0].count)
})
