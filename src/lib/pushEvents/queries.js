import { config } from '../../config.js'
import { query } from '../../db/pool.js'

export async function getPushOverview() {
  const { rows: platformRows } = await query(
    `SELECT platform,
            count(*) FILTER (WHERE is_active)::int AS active_count,
            count(*) FILTER (WHERE NOT is_active)::int AS inactive_count
       FROM push_subscriptions
      GROUP BY platform`,
  )
  const { rows: channelRows } = await query(
    `SELECT p.channel, count(DISTINCT s.id)::int AS subscriber_count
       FROM push_topic_preferences p
       JOIN push_subscriptions s ON s.id = p.subscription_id
      WHERE s.is_active = true AND p.is_enabled = true
      GROUP BY p.channel`,
  )

  const byPlatform = { web: 0, android: 0, ios: 0 }
  let inactiveTotal = 0
  for (const row of platformRows) {
    byPlatform[row.platform] = Number(row.active_count)
    inactiveTotal += Number(row.inactive_count)
  }

  const byChannel = { news: 0, job: 0, classified: 0 }
  for (const row of channelRows) {
    byChannel[row.channel] = Number(row.subscriber_count)
  }

  const webEnabled = Boolean(config.push.vapidPublicKey && config.push.vapidPrivateKey)
  const mobileEnabled = Boolean(config.push.firebaseServiceAccountJson)

  return {
    config: {
      enabled: webEnabled || mobileEnabled,
      webEnabled,
      mobileEnabled,
    },
    subscribers: {
      totalActive: byPlatform.web + byPlatform.android + byPlatform.ios,
      inactiveTotal,
      byPlatform,
      byChannel,
    },
  }
}

export async function listPushEvents({ channel, limit = 20, offset = 0 }) {
  const params = []
  const conditions = []
  if (channel) {
    params.push(channel)
    conditions.push(`channel = $${params.length}`)
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const { rows: countRows } = await query(
    `SELECT count(*)::int AS total FROM push_events ${where}`,
    params,
  )
  const { rows } = await query(
    `SELECT id, entity_type, entity_id, trigger_kind, channel, category_slug, city_slug,
            push_scope, title, body, target_url, status, target_count, sent_count,
            failed_count, last_error, completed_at, created_at
       FROM push_events
       ${where}
      ORDER BY created_at DESC, id DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  )
  return {
    items: rows.map((row) => ({
      id: String(row.id),
      entityType: row.entity_type,
      entityId: row.entity_id ? String(row.entity_id) : null,
      triggerKind: row.trigger_kind,
      channel: row.channel,
      categorySlug: row.category_slug ?? null,
      citySlug: row.city_slug ?? null,
      pushScope: row.push_scope,
      title: row.title,
      body: row.body,
      targetUrl: row.target_url,
      status: row.status,
      targetCount: Number(row.target_count),
      sentCount: Number(row.sent_count),
      failedCount: Number(row.failed_count),
      lastError: row.last_error ?? null,
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
      createdAt: new Date(row.created_at).toISOString(),
    })),
    total: Number(countRows[0].total),
    limit,
    offset,
  }
}

export async function purgePushDeliveryReceipts({
  days = config.push.receiptRetentionDays,
  logger = console,
} = {}) {
  const { rows } = await query('SELECT purge_push_delivery_receipts($1) AS removed', [days])
  const removed = Number(rows[0]?.removed ?? 0)
  logger.info?.({ removed, days }, 'push receipt purge finished')
  return removed
}
