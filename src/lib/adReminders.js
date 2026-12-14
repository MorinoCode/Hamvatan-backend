import { query, withTransaction } from '../db/pool.js'

// یادآوری SLA: درخواست باز بیش از ۴۸ ساعت، حداکثر یک بار در روز به اعضای فعال
// تیم اطلاع داده می‌شود. گیرنده عمداً ایمیل تیم است، نه آگهی‌دهنده؛ این هشدار
// عملیاتی است و نباید به مشتری فشار بیاورد.

const STALE_HOURS = 48
const REMIND_EVERY = "interval '24 hours'"
const BATCH_SIZE = 50

export async function remindStaleAdRequests({
  logger = console,
  runQuery = query,
  withTx = withTransaction,
} = {}) {
  const { rows: stale } = await runQuery(
    `SELECT r.id, r.title, r.advertiser_name, r.created_at,
            floor(extract(epoch FROM now() - r.created_at) / 3600)::int AS age_hours
       FROM ad_requests r
      WHERE r.status IN ('pending', 'needs_info')
        AND r.created_at < now() - ($1 || ' hours')::interval
        AND (r.last_reminder_at IS NULL OR r.last_reminder_at < now() - ${REMIND_EVERY})
      ORDER BY r.created_at
      LIMIT $2`,
    [STALE_HOURS, BATCH_SIZE],
  )

  if (!stale.length) return { reminded: 0 }

  const { rows: team } = await runQuery(
    `SELECT email FROM users
      WHERE status = 'active' AND role IN ('admin', 'moderator') AND email IS NOT NULL`,
  )
  if (!team.length) return { reminded: 0, recipients: 0 }

  let reminded = 0
  for (const request of stale) {
    // claim و درج ایمیل‌ها در یک تراکنش: خطای وسط حلقه نیمی از تیم را دوبار
    // ایمیل نمی‌کند و اجرای هم‌پوشان همان درخواست را دوباره یادآوری نمی‌کند.
    const claimed = await withTx(async (client) => {
      const { rows } = await client.query(
        `UPDATE ad_requests SET last_reminder_at = now()
          WHERE id = $1
            AND (last_reminder_at IS NULL OR last_reminder_at < now() - ${REMIND_EVERY})
          RETURNING id`,
        [request.id],
      )
      if (!rows.length) return false
      for (const member of team) {
        await client.query(
          `INSERT INTO notification_outbox (request_id, recipient, template, payload)
           VALUES ($1, $2, 'ad_request_overdue', $3::jsonb)`,
          [
            request.id,
            member.email,
            JSON.stringify({
              title: request.title || request.advertiser_name,
              advertiserName: request.advertiser_name,
              ageHours: request.age_hours,
            }),
          ],
        )
      }
      return true
    })
    if (claimed) reminded += 1
  }

  const result = { reminded, recipients: team.length }
  logger.info?.(result, 'stale ad requests reminded')
  return result
}
