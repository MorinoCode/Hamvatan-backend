// دادهٔ آزمایشی سناریوی «پنج اقدام صف» در هارنس UI.
// مستقیم در DB می‌نویسد تا سقف نرخ فرم عمومی آزمون را نشکند؛ همهٔ ردیف‌ها با
// advertiser_name = marker علامت می‌خورند و در teardown پاک می‌شوند.
//
//   node --env-file-if-exists=.env scripts/ui-ad-actions.js seed <marker>
//   node --env-file-if-exists=.env scripts/ui-ad-actions.js clear <marker>
//
// seed یک JSON چاپ می‌کند: { W1440: { approve, full, edit, needs, reject, assign }, W390: {...} }
// هر ردیف: { id, title }.
//
// چیدمان جایگاه‌ها عمداً جداست تا ظرفیت هر جایگاه فقط یک‌بار مصرف شود:
//   • approve/full هر ویوپورت روی جایگاهی با ظرفیت ۱ → بعد از تأیید «پر» می‌شود
//     و ردیف full همان حالت را روی دادهٔ واقعی صفحه می‌سنجد (بدون ساختن آگهی دستی).
//   • بقیهٔ اقدام‌ها ظرفیت مصرف نمی‌کنند و روی جایگاه‌های خالی دیگر می‌نشینند.

import { closePool, query } from '../src/db/pool.js'

const [command, marker] = process.argv.slice(2)

if (!marker) throw new Error('marker لازم است')

const stamp = Date.now().toString(36)
const emailSlug = marker.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 70)

const ACTIONS = ['approve', 'full', 'edit', 'needs', 'reject', 'assign']
const OTHER_PLACEMENTS = {
  edit: 'businesses-bottom',
  needs: 'advertise-top',
  reject: 'status-top',
  assign: 'listing-status-top',
}
const CAPACITY_PLACEMENT = { W1440: 'news-bottom', W390: 'classifieds-bottom' }

async function seed() {
  const viewports = {}
  for (const [prefix, capacityPlacement] of Object.entries(CAPACITY_PLACEMENT)) {
    const rows = {}
    for (const action of ACTIONS) {
      const title = `${marker} ${prefix} ${action}`
      const placement =
        action === 'approve' || action === 'full' ? capacityPlacement : OTHER_PLACEMENTS[action]
      const { rows: inserted } = await query(
        `INSERT INTO ad_requests
           (advertiser_name, contact_name, contact_email, contact_phone,
            placement_code, type, title, image_url, image_width, image_height,
            target_url, status)
         VALUES ($1, 'UI Action', $2, '+46700000000', $3, 'banner', $4, $5, 1200, 400, $6, 'pending')
         RETURNING id, title`,
        [
          marker,
          `ui-ad-actions-${emailSlug}-${stamp}-${prefix.toLowerCase()}-${action}@example.test`,
          placement,
          title,
          'https://example.test/ui-ad-actions/banner.png',
          `https://example.test/ui-ad-actions/${prefix}/${action}`,
        ],
      )
      rows[action] = { id: String(inserted[0].id), title: inserted[0].title }
    }
    viewports[prefix] = rows
  }

  console.log(JSON.stringify(viewports))
}

async function clear() {
  const { rows: requests } = await query(
    'SELECT id, creative_id, campaign_id FROM ad_requests WHERE advertiser_name = $1',
    [marker],
  )
  const ids = requests.map((row) => row.id)
  const creativeIds = requests.map((row) => row.creative_id).filter(Boolean)
  const campaignIds = requests.map((row) => row.campaign_id).filter(Boolean)

  const { rows: campaigns } = campaignIds.length
    ? await query('SELECT advertiser_id FROM ad_campaigns WHERE id = ANY($1::bigint[])', [campaignIds])
    : { rows: [] }
  const advertiserIds = campaigns.map((row) => row.advertiser_id).filter(Boolean)

  if (ids.length) {
    await query('DELETE FROM notification_outbox WHERE request_id = ANY($1::bigint[])', [ids])
    await query('DELETE FROM ad_requests WHERE id = ANY($1::bigint[])', [ids])
  }
  // تأیید، کریتیو/کمپین واقعی می‌سازد؛ ترتیب حذف باید FKها را رعایت کند.
  if (creativeIds.length) {
    await query('DELETE FROM ad_creative_placements WHERE creative_id = ANY($1::bigint[])', [creativeIds])
    await query('DELETE FROM ad_creatives WHERE id = ANY($1::bigint[])', [creativeIds])
  }
  if (campaignIds.length) await query('DELETE FROM ad_campaigns WHERE id = ANY($1::bigint[])', [campaignIds])
  if (advertiserIds.length) await query('DELETE FROM advertisers WHERE id = ANY($1::bigint[])', [advertiserIds])

  // audit حذف نمی‌شود: زنجیرهٔ hash فقط append است.
  console.log(`✓ ${ids.length} درخواست آزمایشی اقدام‌های صف پاک شد`)
}

// باقی‌ماندهٔ هر اجرا (نه فقط marker فعلی): گیت CI بعد از هر اجرا صفر بودن این
// اعداد را می‌خواهد، تا شکستِ teardown پنهان نماند.
async function leftovers() {
  const { rows } = await query(
    `SELECT
       (SELECT count(*) FROM ad_requests WHERE advertiser_name LIKE 'UI-ADACT-%')::int AS requests,
       (SELECT count(*) FROM ad_creatives WHERE title LIKE 'UI-ADACT-%')::int AS creatives`,
  )
  console.log(JSON.stringify(rows[0]))
}

try {
  if (command === 'seed') await seed()
  else if (command === 'clear') await clear()
  else if (command === 'leftovers') await leftovers()
  else throw new Error('دستور باید seed، clear یا leftovers باشد')
} catch (error) {
  console.error(`✗ ${error.message}`)
  process.exitCode = 1
} finally {
  await closePool()
}
