import { config } from '../config.js'
import { query, withTransaction } from '../db/pool.js'
import { likeContains } from './queryParams.js'

// هشدار جست‌وجوی ذخیره‌شده: تطبیق آگهی‌های تازه با فیلترهای ذخیره‌شده و
// ساخت یک ایمیل دوره‌ای (digest) در همان صف `notification_outbox`.
//
// چرا ایمیل دوره‌ای: هر آگهی جدید یک ایمیل جدا یعنی اسپم؛ یک digest هر ۶۰
// دقیقه حداکثر، هم حلقهٔ بازگشت می‌سازد و هم بار ورق‌زدن API را کم می‌کند.
//
// هیچ متن یا نشانی جعلی ساخته نمی‌شود: مقایسه در SQL و روی همان ویوهای
// منتشرشده (`active_job_ads`/`active_classified_ads`) است، پس پیش‌نویس یا
// آگهی منقضی هرگز در ایمیل نمی‌آید.

const MATCH_LIMIT = 5

const KIND_CONFIG = {
  job: {
    label: 'آگهی کاری',
    basePath: '/jobs/',
    categoryTable: 'job_categories',
  },
  classified: {
    label: 'آگهی متفرقه',
    basePath: '/classifieds/',
    categoryTable: 'classified_categories',
  },
}

export function alertKindLabel(kind) {
  return KIND_CONFIG[kind]?.label ?? 'آگهی'
}

/** برچسب خوانای فیلترها برای موضوع/متن ایمیل (نه فیلد ذخیره‌شده). */
export function alertFilterLabel({ kind, categoryLabel, q }) {
  const parts = [alertKindLabel(kind)]
  if (categoryLabel) parts.push(categoryLabel)
  if (q) parts.push(`«${q}»`)
  return parts.join(' · ')
}

export async function findCategoryLabel(kind, slug) {
  const table = KIND_CONFIG[kind]?.categoryTable
  if (!table || !slug) return null
  const { rows } = await query(`SELECT name_fa FROM ${table} WHERE slug = $1 AND is_active`, [slug])
  return rows[0]?.name_fa ?? null
}

/**
 * ثبت هشدار. اگر همین فیلترها از قبل فعال باشد ردیف تازه ساخته نمی‌شود و
 * همان توکن برمی‌گردد؛ توکن هرگز در پاسخ API عمومی برنمی‌گردد و فقط به ایمیل
 * صاحب هشدار می‌رود.
 */
const MAX_ACTIVE_ALERTS_PER_EMAIL = 20

export async function createSavedAlert({ email, kind, categorySlug = null, q = null }) {
  return withTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('saved_alert:' || $1))", [email])

    const { rows: existing } = await client.query(
      `SELECT public_token
         FROM saved_search_alerts
        WHERE email = $1 AND kind = $2
          AND coalesce(category_slug, '') = coalesce($3, '')
          AND coalesce(q, '') = coalesce($4, '')
          AND status = 'active'
        LIMIT 1`,
      [email, kind, categorySlug, q],
    )
    if (existing[0]) return { created: false, token: existing[0].public_token }

    const { rows: countRows } = await client.query(
      `SELECT count(*)::int AS active_count
         FROM saved_search_alerts
        WHERE email = $1 AND status = 'active'`,
      [email],
    )
    if (Number(countRows[0]?.active_count ?? 0) >= MAX_ACTIVE_ALERTS_PER_EMAIL) {
      return { created: false, token: null }
    }

    const { rows: inserted } = await client.query(
      `INSERT INTO saved_search_alerts (email, kind, category_slug, q)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email, kind, coalesce(category_slug, ''), coalesce(q, ''))
         WHERE status = 'active'
         DO NOTHING
       RETURNING public_token`,
      [email, kind, categorySlug, q],
    )

    if (inserted[0]) return { created: true, token: inserted[0].public_token }

    const { rows: raced } = await client.query(
      `SELECT public_token
         FROM saved_search_alerts
        WHERE email = $1 AND kind = $2
          AND coalesce(category_slug, '') = coalesce($3, '')
          AND coalesce(q, '') = coalesce($4, '')
          AND status = 'active'
        LIMIT 1`,
      [email, kind, categorySlug, q],
    )
    return { created: false, token: raced[0]?.public_token ?? null }
  })
}

/** ایمیل خوش‌آمد/تأیید بلافاصله پس از ثبت (لینک مدیریت و لغو را می‌دهد). */
export async function enqueueSavedAlertWelcome({ email, kind, categoryLabel, q, token }) {
  const filterLabel = alertFilterLabel({ kind, categoryLabel, q })
  await query(
    `INSERT INTO notification_outbox (recipient, template, payload)
     VALUES ($1, 'saved_alert_welcome', $2::jsonb)`,
    [email, JSON.stringify({ kind, filterLabel, categoryLabel, q: q ?? null, token })],
  )
}

export async function getSavedAlert(token) {
  const { rows } = await query(
    `SELECT kind, category_slug, q, status, created_at, last_notified_at
       FROM saved_search_alerts
      WHERE public_token = $1`,
    [token],
  )
  const row = rows[0]
  if (!row) return null
  return {
    kind: row.kind,
    categorySlug: row.category_slug,
    categoryLabel: await findCategoryLabel(row.kind, row.category_slug),
    q: row.q ?? '',
    status: row.status,
    createdAt: row.created_at,
    lastNotifiedAt: row.last_notified_at,
  }
}

/** لغو فقط با توکن ایمیل؛ idempotent است و ردیف را برای audit نگه می‌دارد. */
export async function unsubscribeSavedAlert(token) {
  const { rows } = await query(
    `UPDATE saved_search_alerts
        SET status = 'unsubscribed'
      WHERE public_token = $1 AND status = 'active'
      RETURNING id`,
    [token],
  )
  if (rows[0]) return { unsubscribed: true }

  const { rows: existing } = await query(
    'SELECT status FROM saved_search_alerts WHERE public_token = $1',
    [token],
  )
  if (!existing[0]) return null
  return { unsubscribed: existing[0].status === 'unsubscribed' }
}

/** بازهٔ تطبیق: از آخرین بررسی، ولی نه قدیمی‌تر از lookback (بار اول/ downtime). */
function matchWindow(alert, now) {
  const lookbackStart = new Date(now.getTime() - config.savedAlerts.lookbackHours * 60 * 60 * 1000)
  const candidates = [alert.last_checked_at, alert.last_notified_at, alert.created_at]
    .filter(Boolean)
    .map((value) => new Date(value).getTime())
  return new Date(Math.max(lookbackStart.getTime(), ...candidates, 0))
}

async function findMatches(alert, since) {
  const category = alert.category_slug || null
  // CHECK جدول q را یا NULL یا دست‌کم دو نویسه می‌کند؛ رشتهٔ تهی ممکن نیست.
  const q = alert.q
  const like = q ? likeContains(q) : null

  if (alert.kind === 'job') {
    const { rows } = await query(
      `SELECT j.slug, j.title, j.published_at, c.name_fa AS category_label
         FROM active_job_ads j
         JOIN job_categories c ON c.id = j.category_id
        WHERE j.published_at > $1
          AND ($2::text IS NULL OR c.slug = $2)
          AND (
                $3::text IS NULL
                OR j.title ILIKE $4 ESCAPE '\\'
                OR coalesce(j.company_display_name, '') ILIKE $4 ESCAPE '\\'
                OR j.search_vector @@ websearch_to_tsquery('simple', $3)
              )
        ORDER BY j.published_at DESC, j.id DESC
        LIMIT ${MATCH_LIMIT + 1}`,
      [since, category, q, like],
    )
    return rows
  }

  const { rows } = await query(
    `SELECT a.slug, a.title, a.published_at, c.name_fa AS category_label
       FROM active_classified_ads a
       JOIN classified_categories c ON c.id = a.category_id
      WHERE a.published_at > $1
        AND ($2::text IS NULL OR c.slug = $2)
        AND (
              $3::text IS NULL
              OR a.title ILIKE $4 ESCAPE '\\'
              OR a.description ILIKE $4 ESCAPE '\\'
              OR a.search_vector @@ websearch_to_tsquery('simple', $3)
            )
      ORDER BY a.published_at DESC, a.id DESC
      LIMIT ${MATCH_LIMIT + 1}`,
    [since, category, q, like],
  )
  return rows
}

function matchUrl(kind, slug) {
  return `${config.appOrigin}${KIND_CONFIG[kind].basePath}${encodeURIComponent(slug)}`
}

/**
 * یک دور dispatch: هشدارهای فعال را می‌خواند، تطبیق می‌دهد و برای هر هشدار
 * حداکثر یک ایمیل digest در صف می‌گذارد.
 *
 * - throttle: اگر کمتر از `minNotifyMinutes` از ایمیل قبلی گذشته باشد، هشدار
 *   این دور اصلاً claim نمی‌شود (فیلتر در SQL، پیش از LIMIT) و last_checked_at
 *   جلو نمی‌رود تا آگهی‌ها گم نشوند. اگر فیلتر بعد از LIMIT بود، ردیف‌های
 *   throttle‌شده (که last_checked_at قدیمی دارند) کل batch را پر می‌کردند و
 *   هشدارهای دیگر هرگز بررسی نمی‌شدند.
 * - به‌روزرسانی last_checked_at و درج outbox در یک تراکنش‌اند تا ری‌استارت
 *   بین این دو، ایمیل تکراری نسازد.
 */
export async function runSavedSearchAlerts({ logger = console, now = new Date() } = {}) {
  const { rows: alerts } = await query(
    `SELECT id, email, kind, category_slug, q, public_token, created_at,
            last_checked_at, last_notified_at
       FROM saved_search_alerts
      WHERE status = 'active'
        AND (last_notified_at IS NULL
             OR last_notified_at <= $2::timestamptz - make_interval(mins => $3::int))
      ORDER BY last_checked_at NULLS FIRST, id
      LIMIT $1`,
    [config.savedAlerts.batchSize, now, config.savedAlerts.minNotifyMinutes],
  )

  const stats = { checked: alerts.length, matched: 0, enqueued: 0 }

  for (const alert of alerts) {
    const since = matchWindow(alert, now)
    const rows = await findMatches(alert, since)
    if (!rows.length) {
      await query('UPDATE saved_search_alerts SET last_checked_at = $2 WHERE id = $1', [alert.id, now])
      continue
    }

    stats.matched += 1
    const items = rows.slice(0, MATCH_LIMIT).map((row) => ({
      title: row.title,
      url: matchUrl(alert.kind, row.slug),
      publishedAt: new Date(row.published_at).toISOString(),
    }))
    const filterLabel = alertFilterLabel({
      kind: alert.kind,
      categoryLabel: rows[0].category_label,
      q: alert.q,
    })

    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO notification_outbox (recipient, template, payload)
         VALUES ($1, 'saved_alert', $2::jsonb)`,
        [
          alert.email,
          JSON.stringify({
            kind: alert.kind,
            filterLabel,
            token: alert.public_token,
            items,
            hasMore: rows.length > MATCH_LIMIT,
          }),
        ],
      )
      await client.query(
        `UPDATE saved_search_alerts
            SET last_checked_at = $2, last_notified_at = $2
          WHERE id = $1`,
        [alert.id, now],
      )
    })
    stats.enqueued += 1
  }

  if (stats.enqueued > 0) logger.info?.(stats, 'saved search alerts dispatched')
  return stats
}
