import { randomUUID } from 'node:crypto'
import { config } from '../config.js'
import { query, withTransaction } from '../db/pool.js'
import { createPushTransport } from './pushTransport.js'
import { sanitizePlainText } from './sanitize.js'

const MAX_RETRIES_DEACTIVATE = 5
const WORKER_LEASE_SECONDS = 300

function clampText(text, minLen, maxLen, fallback) {
  const clean = sanitizePlainText(String(text ?? '')).trim()
  if (clean.length < minLen) return fallback
  return clean.slice(0, maxLen)
}

function safeTargetUrl(url) {
  const text = String(url ?? '').trim()
  if (/^\/[A-Za-z0-9_./?&=%-]*$/.test(text) && !text.startsWith('//')) return text
  return '/'
}

function getConfiguredPlatforms(transport) {
  if (typeof transport?.enabledPlatforms === 'function') {
    return transport.enabledPlatforms()
  }
  return ['web', 'android', 'ios']
}

/**
 * ثبت تک‌ردیف رویداد پوش در صف بدون کندکردن تراکنش انتشار خبر/آگهی.
 * کلید ضدتکرار روی (entity_type, entity_id, trigger_kind) مانع ارسال دوباره هنگام ویرایش می‌شود.
 */
export async function enqueuePushEvent(
  dbClient,
  {
    entityType,
    entityId = null,
    triggerKind = 'publish',
    channel,
    categorySlug = null,
    citySlug = null,
    pushScope = 'category',
    title,
    body,
    targetUrl,
    imageUrl = null,
    createdByAdminId = null,
  },
) {
  const safeTitle = clampText(title, 2, 160, 'اعلان تازه در هم‌وطن')
  const safeBody = clampText(body, 2, 400, 'جزئیات کامل را در سایت هم‌وطن ببینید.')
  const safeUrl = safeTargetUrl(targetUrl)

  const { rows } = await dbClient.query(
    `INSERT INTO push_events
       (entity_type, entity_id, trigger_kind, channel, category_slug, city_slug,
        push_scope, title, body, target_url, image_url, created_by_admin_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (entity_type, entity_id, trigger_kind) WHERE entity_id IS NOT NULL DO NOTHING
     RETURNING id, status`,
    [
      entityType,
      entityId,
      triggerKind,
      channel,
      categorySlug,
      citySlug,
      pushScope,
      safeTitle,
      safeBody,
      safeUrl,
      imageUrl ?? null,
      createdByAdminId,
    ],
  )
  return rows[0] ?? null
}

/**
 * یافتن دستگاه‌های فعالِ منطبق با موضوع/فیلترهای رویداد که هنوز رسیدی برای این رویداد ندارند.
 */
export async function findMatchingSubscriptions(event, { limit = 250, platforms = null } = {}) {
  if (Array.isArray(platforms) && platforms.length === 0) return []
  const platformFilter = Array.isArray(platforms) ? platforms : null
  const searchableText = `${event.title ?? ''} ${event.body ?? ''}`.toLowerCase()

  if (event.channel === 'all' || event.push_scope === 'all') {
    const params = platformFilter ? [event.id, limit, platformFilter] : [event.id, limit]
    const platformClause = platformFilter ? 'AND s.platform = ANY($3)' : ''
    const { rows } = await query(
      `SELECT DISTINCT s.id, s.platform, s.device_token, s.web_subscription
         FROM push_subscriptions s
         JOIN push_topic_preferences p ON p.subscription_id = s.id AND p.is_enabled = true
        WHERE s.is_active = true
          ${platformClause}
          AND NOT EXISTS (
            SELECT 1 FROM push_delivery_receipts r
             WHERE r.event_id = $1 AND r.subscription_id = s.id
          )
        ORDER BY s.id ASC
        LIMIT $2`,
      params,
    )
    return rows.map((row) => ({
      id: String(row.id),
      platform: row.platform,
      deviceToken: row.device_token,
      webSubscription: row.web_subscription,
    }))
  }

  if (event.channel === 'news') {
    const isUrgent = event.push_scope === 'urgent'
    const scopeFilter = isUrgent ? 'true' : '(p.category_slug IS NULL OR p.category_slug = $2)'
    const params = isUrgent ? [event.id, limit] : [event.id, event.category_slug, limit]
    const limitParam = isUrgent ? '$2' : '$3'
    let platformClause = ''
    if (platformFilter) {
      params.push(platformFilter)
      platformClause = `AND s.platform = ANY($${params.length})`
    }

    const { rows } = await query(
      `SELECT DISTINCT s.id, s.platform, s.device_token, s.web_subscription
         FROM push_subscriptions s
         JOIN push_topic_preferences p ON p.subscription_id = s.id
        WHERE s.is_active = true
          AND p.is_enabled = true
          AND p.channel = 'news'
          AND ${scopeFilter}
          ${platformClause}
          AND NOT EXISTS (
            SELECT 1 FROM push_delivery_receipts r
             WHERE r.event_id = $1 AND r.subscription_id = s.id
          )
        ORDER BY s.id ASC
        LIMIT ${limitParam}`,
      params,
    )
    return rows.map((row) => ({
      id: String(row.id),
      platform: row.platform,
      deviceToken: row.device_token,
      webSubscription: row.web_subscription,
    }))
  }

  const params = [event.id, event.channel, event.category_slug, event.city_slug, searchableText, limit]
  let platformClause = ''
  if (platformFilter) {
    params.push(platformFilter)
    platformClause = `AND s.platform = ANY($${params.length})`
  }

  const { rows } = await query(
    `SELECT DISTINCT s.id, s.platform, s.device_token, s.web_subscription
       FROM push_subscriptions s
       JOIN push_topic_preferences p ON p.subscription_id = s.id
      WHERE s.is_active = true
        AND p.is_enabled = true
        AND p.channel = $2
        AND (p.category_slug IS NULL OR p.category_slug = $3)
        AND (p.city_slug IS NULL OR p.city_slug = $4)
        AND (p.q IS NULL OR strpos($5, lower(p.q)) > 0)
        ${platformClause}
        AND NOT EXISTS (
          SELECT 1 FROM push_delivery_receipts r
           WHERE r.event_id = $1 AND r.subscription_id = s.id
        )
      ORDER BY s.id ASC
      LIMIT $6`,
    params,
  )
  return rows.map((row) => ({
    id: String(row.id),
    platform: row.platform,
    deviceToken: row.device_token,
    webSubscription: row.web_subscription,
  }))
}

async function recordDeliveries(eventId, { sentIds, failedIds, deactivatedIds, lastError }) {
  const sent = [...new Set(sentIds)]
  const failed = [...new Set(failedIds)]
  const deactivated = [...new Set(deactivatedIds)]

  return withTransaction(async (client) => {
    let insertedSent = 0
    let insertedDeactivated = 0
    let insertedFailed = 0

    for (const subId of sent) {
      const inserted = await client.query(
        `INSERT INTO push_delivery_receipts (event_id, subscription_id, status)
         VALUES ($1, $2, 'sent') ON CONFLICT DO NOTHING RETURNING 1`,
        [eventId, subId],
      )
      if (inserted.rowCount > 0) {
        insertedSent += inserted.rowCount
        await client.query(
          `UPDATE push_subscriptions
              SET fail_count = 0, last_error = NULL, updated_at = now()
            WHERE id = $1 AND fail_count > 0`,
          [subId],
        )
      }
    }
    for (const subId of deactivated) {
      const inserted = await client.query(
        `INSERT INTO push_delivery_receipts (event_id, subscription_id, status)
         VALUES ($1, $2, 'deactivated') ON CONFLICT DO NOTHING RETURNING 1`,
        [eventId, subId],
      )
      if (inserted.rowCount > 0) {
        insertedDeactivated += inserted.rowCount
        await client.query(
          `UPDATE push_subscriptions
              SET is_active = false,
                  fail_count = fail_count + 1,
                  last_error = $2,
                  updated_at = now()
            WHERE id = $1`,
          [subId, lastError ?? 'unregistered'],
        )
      }
    }
    for (const subId of failed) {
      const inserted = await client.query(
        `INSERT INTO push_delivery_receipts (event_id, subscription_id, status)
         VALUES ($1, $2, 'failed') ON CONFLICT DO NOTHING RETURNING 1`,
        [eventId, subId],
      )
      if (inserted.rowCount > 0) {
        insertedFailed += inserted.rowCount
        await client.query(
          `UPDATE push_subscriptions
              SET fail_count = fail_count + 1,
                  is_active = CASE WHEN fail_count + 1 >= $3 THEN false ELSE is_active END,
                  last_error = $2,
                  updated_at = now()
            WHERE id = $1`,
          [subId, lastError ?? 'delivery_failed', MAX_RETRIES_DEACTIVATE],
        )
      }
    }

    const totalAttempted = insertedSent + insertedFailed + insertedDeactivated
    const totalFailed = insertedFailed + insertedDeactivated
    if (totalAttempted > 0) {
      await client.query(
        `UPDATE push_events
            SET target_count = target_count + $2,
                sent_count = sent_count + $3,
                failed_count = failed_count + $4,
                last_error = coalesce($5, last_error),
                updated_at = now()
          WHERE id = $1`,
        [eventId, totalAttempted, insertedSent, totalFailed, lastError],
      )
    }
    return totalAttempted
  })
}

/**
 * پردازش رویدادهای صف پوش نوتیفیکیشن به‌صورت بچ‌های کنترل‌شده.
 */
const MAX_EVENT_ATTEMPTS = 5

export async function dispatchPushEventsBatch({
  transport = createPushTransport(),
  batchSize = config.push.batchSize,
  maxBatches = Infinity,
  logger = console,
} = {}) {
  const workerId = randomUUID()
  const enabledPlatforms = getConfiguredPlatforms(transport)
  const { rows: claimedEvents } = await withTransaction(async (client) => {
    return client.query(
      `WITH next_events AS (
         SELECT id FROM push_events
          WHERE status IN ('queued', 'processing')
            AND (locked_until IS NULL OR locked_until < now())
            AND (next_retry_at IS NULL OR next_retry_at <= now())
          ORDER BY created_at ASC, id ASC
          LIMIT 5
          FOR UPDATE SKIP LOCKED
       )
       UPDATE push_events e
          SET status = 'processing',
              locked_by = $1,
              locked_until = now() + ($2 * interval '1 second'),
              updated_at = now()
         FROM next_events
        WHERE e.id = next_events.id
       RETURNING e.*`,
      [workerId, WORKER_LEASE_SECONDS],
    )
  })

  let eventsProcessed = 0
  let totalSent = 0
  let totalFailed = 0
  let totalDeactivated = 0

  for (const event of claimedEvents) {
    eventsProcessed += 1
    let done = false
    let batchesRun = 0

    try {
      while (!done) {
        if (batchesRun >= maxBatches) {
          await query(
            `UPDATE push_events
                SET status = 'queued',
                    locked_by = NULL,
                    locked_until = NULL,
                    updated_at = now()
              WHERE id = $1 AND locked_by = $2`,
            [event.id, workerId],
          )
          break
        }
        batchesRun += 1
        const deliveries = await findMatchingSubscriptions(event, {
          limit: batchSize,
          platforms: enabledPlatforms,
        })
        if (!deliveries.length) {
          await query(
            `UPDATE push_events
                SET status = 'completed',
                    completed_at = now(),
                    locked_by = NULL,
                    locked_until = NULL,
                    updated_at = now()
              WHERE id = $1 AND locked_by = $2`,
            [event.id, workerId],
          )
          done = true
          break
        }

        const result = await transport.sendBatch(deliveries, {
          title: event.title,
          body: event.body,
          targetUrl: event.target_url,
          channel: event.channel,
          imageUrl: event.image_url,
          entityType: event.entity_type,
          entityId: event.entity_id ? String(event.entity_id) : null,
        })

        const recorded = await recordDeliveries(event.id, result)
        totalSent += result.sentIds.length
        totalFailed += result.failedIds.length
        totalDeactivated += result.deactivatedIds.length

        if (deliveries.length < batchSize || recorded === 0) {
          await query(
            `UPDATE push_events
                SET status = 'completed',
                    completed_at = now(),
                    locked_by = NULL,
                    locked_until = NULL,
                    updated_at = now()
              WHERE id = $1 AND locked_by = $2`,
            [event.id, workerId],
          )
          done = true
        } else {
          await query(
            `UPDATE push_events
                SET locked_until = now() + ($2 * interval '1 second'),
                    updated_at = now()
              WHERE id = $1 AND locked_by = $3`,
            [event.id, WORKER_LEASE_SECONDS, workerId],
          )
        }
      }
    } catch (err) {
      const nextAttempt = Number(event.attempt_count ?? 0) + 1
      const terminal = nextAttempt >= MAX_EVENT_ATTEMPTS
      const backoffSeconds = Math.min(3600, 30 * 2 ** Math.min(6, nextAttempt - 1))
      await query(
        `UPDATE push_events
            SET status = CASE WHEN $4::boolean THEN 'failed' ELSE 'queued' END,
                attempt_count = $5,
                next_retry_at = CASE WHEN $4::boolean THEN NULL ELSE now() + ($6 * interval '1 second') END,
                locked_by = NULL,
                locked_until = NULL,
                last_error = $2,
                updated_at = now()
          WHERE id = $1 AND locked_by = $3`,
        [
          event.id,
          String(err?.message ?? 'dispatch_failed').slice(0, 300),
          workerId,
          terminal,
          nextAttempt,
          backoffSeconds,
        ],
      ).catch(() => {})
      logger.warn?.({ eventId: String(event.id), err }, 'push event dispatch failed')
      continue
    }

    logger.info?.({ eventId: String(event.id), channel: event.channel }, 'push event dispatched')
  }

  return { eventsProcessed, totalSent, totalFailed, totalDeactivated }
}

/**
 * آمار مشترکان و وضعیت پیکربندی پوش برای پنل مدیریت.
 */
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
