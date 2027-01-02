import { query } from '../../db/pool.js'
import { sanitizePlainText } from '../sanitize.js'

function clampText(text, minLen, maxLen, fallback) {
  const clean = sanitizePlainText(String(text ?? '')).trim()
  if (clean.length < minLen) return fallback
  return clean.slice(0, maxLen)
}

function safeTargetUrl(url) {
  const text = String(url ?? '').trim()
  if (/^\/(?!\/)[A-Za-z0-9_./?&=%-]*$/.test(text)) return text
  return '/'
}

function safeImageUrl(url) {
  const text = String(url ?? '').trim()
  if (!text) return null
  if (/^\/api\/media\/(?!.*\.\.)[A-Za-z0-9_./-]+$/.test(text)) return text
  try {
    const parsed = new URL(text)
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
      return parsed.href
    }
  } catch {
    // URL نامعتبر نادیده گرفته می‌شود.
  }
  return null
}

function mapSubscriptionRow(row) {
  return {
    id: String(row.id),
    platform: row.platform,
    deviceToken: row.device_token,
    webSubscription: row.web_subscription,
  }
}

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
  const safeImage = safeImageUrl(imageUrl)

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
      safeImage,
      createdByAdminId,
    ],
  )
  return rows[0] ?? null
}

export async function findMatchingSubscriptions(event, { limit = 250, platforms = null } = {}) {
  if (Array.isArray(platforms) && platforms.length === 0) return []
  const platformFilter = Array.isArray(platforms) ? platforms : null
  const searchableText = `${event.title ?? ''} ${event.body ?? ''}`.toLowerCase()

  if (event.channel === 'all' || event.push_scope === 'all') {
    const params = platformFilter ? [event.id, limit, platformFilter] : [event.id, limit]
    const platformClause = platformFilter ? 'AND s.platform = ANY($3)' : ''
    const { rows } = await query(
      `SELECT s.id, s.platform, s.device_token, s.web_subscription
         FROM push_subscriptions s
        WHERE s.is_active = true
          ${platformClause}
          AND EXISTS (
            SELECT 1 FROM push_topic_preferences p
             WHERE p.subscription_id = s.id AND p.is_enabled = true
          )
          AND NOT EXISTS (
            SELECT 1 FROM push_delivery_receipts r
             WHERE r.event_id = $1 AND r.subscription_id = s.id
          )
        ORDER BY s.id ASC
        LIMIT $2`,
      params,
    )
    return rows.map(mapSubscriptionRow)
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
      `SELECT s.id, s.platform, s.device_token, s.web_subscription
         FROM push_subscriptions s
        WHERE s.is_active = true
          ${platformClause}
          AND EXISTS (
            SELECT 1 FROM push_topic_preferences p
             WHERE p.subscription_id = s.id
               AND p.is_enabled = true
               AND p.channel = 'news'
               AND ${scopeFilter}
          )
          AND NOT EXISTS (
            SELECT 1 FROM push_delivery_receipts r
             WHERE r.event_id = $1 AND r.subscription_id = s.id
          )
        ORDER BY s.id ASC
        LIMIT ${limitParam}`,
      params,
    )
    return rows.map(mapSubscriptionRow)
  }

  const isUrgent = event.push_scope === 'urgent'
  const params = isUrgent
    ? [event.id, event.channel, limit]
    : [event.id, event.channel, event.category_slug, event.city_slug, searchableText, limit]
  const limitParam = isUrgent ? '$3' : '$6'
  const scopeClause = isUrgent
    ? ''
    : `AND (p.category_slug IS NULL OR p.category_slug = $3)
       AND (p.city_slug IS NULL OR p.city_slug = $4)
       AND (p.q IS NULL OR strpos($5, lower(p.q)) > 0)`
  let platformClause = ''
  if (platformFilter) {
    params.push(platformFilter)
    platformClause = `AND s.platform = ANY($${params.length})`
  }

  const { rows } = await query(
    `SELECT s.id, s.platform, s.device_token, s.web_subscription
       FROM push_subscriptions s
      WHERE s.is_active = true
        ${platformClause}
        AND EXISTS (
          SELECT 1 FROM push_topic_preferences p
           WHERE p.subscription_id = s.id
             AND p.is_enabled = true
             AND p.channel = $2
             ${scopeClause}
        )
        AND NOT EXISTS (
          SELECT 1 FROM push_delivery_receipts r
           WHERE r.event_id = $1 AND r.subscription_id = s.id
        )
      ORDER BY s.id ASC
      LIMIT ${limitParam}`,
    params,
  )
  return rows.map(mapSubscriptionRow)
}
