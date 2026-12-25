import { query, withTransaction } from '../db/pool.js'

// صف انتظار جایگاه‌های پر.
//
// قاعده: آگهی هرگز بی‌صدا «ساخته‌شده ولی نمایش‌داده‌نشده» نمی‌ماند. اگر هنگام
// ساخت، جایگاهِ تک‌ظرفیتی پر باشد، کریتیو در صف ثبت می‌شود و این job با آزاد
// شدن جا (پایان کمپین، خاموش‌شدن یا آرشیو آگهی دیگر) آن را خودکار فعال می‌کند.
// قفل advisory باعث می‌شود دو نمونه API هم‌زمان یک صندلی را به دو آگهی ندهند.

const BATCH_SIZE = 200

export async function promoteAdWaitlist({
  logger = console,
  runQuery = query,
  withTx = withTransaction,
} = {}) {
  const { rows: candidates } = await runQuery(
    `SELECT w.id, w.creative_id, w.placement_id, w.campaign_id,
            p.max_items, cp.starts_at, cp.ends_at
       FROM ad_placement_waitlist w
       JOIN ad_placements p   ON p.id = w.placement_id AND p.is_active
       JOIN ad_campaigns cp   ON cp.id = w.campaign_id
       JOIN ad_creatives cr   ON cr.id = w.creative_id
      WHERE w.status = 'waiting'
        AND cp.status = 'active'
        AND cp.starts_at <= now()
        AND cp.ends_at > now()
        AND cr.is_active
        AND cr.deleted_at IS NULL
      ORDER BY w.requested_at, w.id
      LIMIT $1`,
    [BATCH_SIZE],
  )

  let activated = 0
  for (const row of candidates) {
    const promoted = await withTx(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('ad_waitlist_promote'))")

      const { rows: usage } = await client.query(
        `SELECT p.max_items,
                (SELECT count(*)::int
                   FROM ad_creative_placements cpl
                   JOIN ad_creatives c2 ON c2.id = cpl.creative_id
                   JOIN ad_campaigns c3 ON c3.id = c2.campaign_id
                  WHERE cpl.placement_id = p.id
                    AND c2.is_active
                    AND c2.deleted_at IS NULL
                    AND c3.status = 'active'
                    AND c3.starts_at < $3::timestamptz
                    AND c3.ends_at > $2::timestamptz) AS booked
           FROM ad_placements p
           JOIN ad_creatives cr ON cr.id = $4 AND cr.is_active AND cr.deleted_at IS NULL
           JOIN ad_campaigns cp ON cp.id = cr.campaign_id
                               AND cp.status = 'active'
                               AND cp.starts_at <= now()
                               AND cp.ends_at > now()
          WHERE p.id = $1 AND p.is_active`,
        [row.placement_id, row.starts_at, row.ends_at, row.creative_id],
      )
      if (!usage[0]) return false
      const maxItems = Number(usage[0].max_items)
      const booked = Number(usage[0].booked)
      if (!maxItems || booked >= maxItems) return false

      // اول خود ردیف صف claim می‌شود: اگر بین SELECT بیرونی و این تراکنش لغو یا
      // فعال شده باشد، جایگاهی برای آگهیِ ازصف‌خارج‌شده ساخته نمی‌شود.
      const { rows: claimed } = await client.query(
        `UPDATE ad_placement_waitlist
            SET status = 'activated', activated_at = now()
          WHERE id = $1 AND status = 'waiting'
          RETURNING id`,
        [row.id],
      )
      if (!claimed.length) return false

      // اگر ردیف قبلاً ساخته شده باشد (تکرار job)، ON CONFLICT آن را نگه می‌دارد.
      await client.query(
        `INSERT INTO ad_creative_placements (creative_id, placement_id)
         VALUES ($1, $2)
         ON CONFLICT (creative_id, placement_id) DO NOTHING`,
        [row.creative_id, row.placement_id],
      )
      return true
    })
    if (promoted) activated += 1
  }

  const result = { checked: candidates.length, activated }
  if (activated) logger.info?.(result, 'ad waitlist promoted')
  return result
}
