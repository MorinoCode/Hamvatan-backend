import { query, withTransaction } from '../db/pool.js'

const DEFAULT_DAYS_AHEAD = 3
const BATCH_LIMIT = 100

/**
 * یادآوری خودکار پیش از انقضای آگهی‌های کاری و متفرقه (به‌صورت پیش‌فرض ۳ روز پیش از انقضا).
 * برای هر آگهی فعالِ در آستانهٔ انقضا حداکثر یک بار ایمیل یادآوری با لینک تمدید در صف می‌گذارد.
 */
export async function remindExpiringListings({ daysAhead = DEFAULT_DAYS_AHEAD, logger = console } = {}) {
  const days = Math.max(1, Math.min(14, Number(daysAhead) || DEFAULT_DAYS_AHEAD))
  let remindedJobs = 0
  let remindedClassifieds = 0

  for (const [kind, table] of [
    ['job', 'job_ads'],
    ['classified', 'classified_ads'],
  ]) {
    const count = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT id, title, contact_email, expires_at, public_token
           FROM ${table}
          WHERE status = 'active'
            AND closed_at IS NULL
            AND contact_email IS NOT NULL
            AND expires_at IS NOT NULL
            AND expires_at > now()
            AND expires_at <= now() + ($1::int * interval '1 day')
            AND expiry_reminded_at IS NULL
          ORDER BY expires_at ASC
          LIMIT $2
          FOR UPDATE SKIP LOCKED`,
        [days, BATCH_LIMIT],
      )

      for (const row of rows) {
        await client.query(
          `INSERT INTO notification_outbox (recipient, template, payload)
           VALUES ($1, 'listing_expiring_soon', $2::jsonb)`,
          [
            row.contact_email,
            JSON.stringify({
              kind,
              title: row.title,
              expiresAt: new Date(row.expires_at).toISOString(),
              publicToken: row.public_token ?? null,
            }),
          ],
        )
        await client.query(`UPDATE ${table} SET expiry_reminded_at = now() WHERE id = $1`, [row.id])
      }
      return rows.length
    })

    if (kind === 'job') remindedJobs = count
    else remindedClassifieds = count
  }

  const result = {
    remindedJobs,
    remindedClassifieds,
    total: remindedJobs + remindedClassifieds,
  }
  logger.info?.(result, 'listing expiry reminders finished')
  return result
}
