import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { query, withTransaction } from '../db/pool.js'
import { HttpError } from './httpError.js'

const CATEGORY_TABLES = {
  news: 'news_categories',
  job: 'job_categories',
  classified: 'classified_categories',
}

export function hashPushValue(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function generateManageSecret() {
  return randomBytes(24).toString('base64url')
}

const MAX_SUBSCRIPTIONS_PER_USER = 50

function safeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function secretsEqual(provided, expectedHash) {
  if (!provided || !expectedHash) return false
  const actual = Buffer.from(hashPushValue(provided), 'utf8')
  const expected = Buffer.from(String(expectedHash), 'utf8')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

/**
 * اعتبارسنجی دسته‌بندی‌ها و شهرها در برابر دیتابیس تا فیلتر نامعتبر ذخیره نشود.
 */
export async function validatePreferences(preferences, dbClient = { query }) {
  const deduped = []
  const seen = new Set()

  for (const pref of preferences) {
    const channel = pref.channel
    const categorySlug = pref.categorySlug ?? null
    const citySlug = channel === 'news' ? null : (pref.citySlug ?? null)
    const q = channel === 'news' ? null : (pref.q ?? null)
    const isEnabled = pref.isEnabled ?? true

    if (categorySlug) {
      const table = CATEGORY_TABLES[channel]
      const { rows } = await dbClient.query(
        `SELECT 1 FROM ${table} WHERE slug = $1 AND is_active LIMIT 1`,
        [categorySlug],
      )
      if (!rows.length) {
        throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', {
          code: 'validation_failed',
          fields: { preferences: `دستهٔ «${categorySlug}» معتبر نیست یا غیرفعال است` },
        })
      }
    }

    if (citySlug) {
      const { rows } = await dbClient.query(
        'SELECT 1 FROM locations WHERE slug = $1 LIMIT 1',
        [citySlug],
      )
      if (!rows.length) {
        throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', {
          code: 'validation_failed',
          fields: { preferences: `شهر «${citySlug}» معتبر نیست` },
        })
      }
    }

    const key = `${channel}|${categorySlug ?? ''}|${citySlug ?? ''}|${q ?? ''}`
    if (!seen.has(key)) {
      seen.add(key)
      deduped.push({ channel, categorySlug, citySlug, q, isEnabled })
    }
  }

  return deduped
}

async function replaceTopicPreferences(client, subscriptionId, preferences) {
  await client.query('DELETE FROM push_topic_preferences WHERE subscription_id = $1', [subscriptionId])
  if (!preferences.length) return
  await client.query(
    `INSERT INTO push_topic_preferences
       (subscription_id, channel, category_slug, city_slug, q, is_enabled)
     SELECT $1, channel, category_slug, city_slug, q, is_enabled
       FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::boolean[])
         AS t(channel, category_slug, city_slug, q, is_enabled)`,
    [
      subscriptionId,
      preferences.map((p) => p.channel),
      preferences.map((p) => p.categorySlug),
      preferences.map((p) => p.citySlug),
      preferences.map((p) => p.q),
      preferences.map((p) => p.isEnabled),
    ],
  )
}

async function loadPreferences(client, subscriptionId) {
  const { rows } = await client.query(
    `SELECT channel, category_slug, city_slug, q, is_enabled
       FROM push_topic_preferences
      WHERE subscription_id = $1
      ORDER BY id ASC`,
    [subscriptionId],
  )
  return rows.map((row) => ({
    channel: row.channel,
    categorySlug: row.category_slug ?? null,
    citySlug: row.city_slug ?? null,
    q: row.q ?? null,
    isEnabled: Boolean(row.is_enabled),
  }))
}

/**
 * ثبت یا به‌روزرسانی اشتراک دستگاه (بدون نیاز به حساب کاربری).
 */
export async function upsertPushSubscription({
  platform,
  deviceToken,
  webSubscription,
  manageSecret,
  preferences,
  userId = null,
  locale = 'fa',
}) {
  const canonicalToken = platform === 'web' ? webSubscription.endpoint : deviceToken
  const tokenHash = hashPushValue(`${platform}:${canonicalToken}`)

  return withTransaction(async (client) => {
    const cleanPrefs = await validatePreferences(preferences, client)
    const { rows: existingRows } = await client.query(
      `SELECT id, device_token, manage_secret_hash, web_subscription, user_id
         FROM push_subscriptions
        WHERE token_hash = $1
        FOR UPDATE`,
      [tokenHash],
    )

    let subscriptionId
    let nextManageSecret = manageSecret ?? null

    if (existingRows[0]) {
      subscriptionId = existingRows[0].id
      const existingUserId = existingRows[0].user_id
      if (existingUserId && userId && String(existingUserId) !== String(userId)) {
        throw new HttpError(403, 'دسترسی تغییر تنظیمات این دستگاه مجاز نیست', { code: 'forbidden' })
      }
      const keepSecret = secretsEqual(nextManageSecret, existingRows[0].manage_secret_hash)
      if (nextManageSecret && !keepSecret) {
        throw new HttpError(403, 'دسترسی تغییر تنظیمات این دستگاه مجاز نیست', { code: 'forbidden' })
      }
      if (!keepSecret) {
        const storedKeys = existingRows[0].web_subscription?.keys
        const providedKeys = webSubscription?.keys
        const sameWebKeys =
          platform === 'web' &&
          safeStringEqual(providedKeys?.auth, storedKeys?.auth) &&
          safeStringEqual(providedKeys?.p256dh, storedKeys?.p256dh)
        // در اپ موبایل (iOS/Android)، بازیابی بدون manageSecret فقط وقتی مجاز است که
        // اشتراک متعلق به کاربر دیگری نباشد (یا همان کاربر واردشده درخواست دهد).
        const ownerMatchesOrGuest =
          !existingUserId || (Boolean(userId) && String(existingUserId) === String(userId))
        const sameNativeToken =
          (platform === 'ios' || platform === 'android') &&
          ownerMatchesOrGuest &&
          safeStringEqual(canonicalToken, existingRows[0].device_token)
        if (!sameWebKeys && !sameNativeToken) {
          throw new HttpError(403, 'برای به‌روزرسانی این اشتراک، کلید مدیریت معتبر لازم است', {
            code: 'forbidden',
          })
        }
        nextManageSecret = generateManageSecret()
      }

      await client.query(
        `UPDATE push_subscriptions
            SET device_token = $2,
                web_subscription = $3::jsonb,
                manage_secret_hash = $4,
                user_id = coalesce(user_id, $5),
                locale = $6,
                is_active = true,
                fail_count = 0,
                last_error = NULL,
                last_seen_at = now(),
                updated_at = now()
          WHERE id = $1`,
        [
          subscriptionId,
          canonicalToken,
          platform === 'web' ? JSON.stringify(webSubscription) : null,
          hashPushValue(nextManageSecret),
          userId,
          locale,
        ],
      )
    } else {
      if (userId) {
        const { rows: countRows } = await client.query(
          'SELECT count(*)::int AS total FROM push_subscriptions WHERE user_id = $1 AND is_active = true',
          [userId],
        )
        if ((countRows[0]?.total ?? 0) >= MAX_SUBSCRIPTIONS_PER_USER) {
          throw new HttpError(429, 'سقف تعداد دستگاه‌های فعال برای این حساب تکمیل است', {
            code: 'subscription_limit_reached',
          })
        }
      }
      nextManageSecret = generateManageSecret()
      const { rows: inserted } = await client.query(
        `INSERT INTO push_subscriptions
           (token_hash, platform, device_token, web_subscription, manage_secret_hash, user_id, locale)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
         RETURNING id`,
        [
          tokenHash,
          platform,
          canonicalToken,
          platform === 'web' ? JSON.stringify(webSubscription) : null,
          hashPushValue(nextManageSecret),
          userId,
          locale,
        ],
      )
      subscriptionId = inserted[0].id
    }

    await replaceTopicPreferences(client, subscriptionId, cleanPrefs)
    const savedPrefs = await loadPreferences(client, subscriptionId)

    return {
      subscriptionId: String(subscriptionId),
      manageSecret: nextManageSecret,
      preferences: savedPrefs,
    }
  })
}

/**
 * تغییر تنظیمات بخش‌ها/دسته‌ها با بررسی manageSecret اختصاصی همان دستگاه.
 */
export async function updatePushPreferences({ subscriptionId, manageSecret, preferences, userId = null }) {
  return withTransaction(async (client) => {
    const cleanPrefs = await validatePreferences(preferences, client)
    const { rows } = await client.query(
      `SELECT id, user_id, manage_secret_hash
         FROM push_subscriptions
        WHERE id = $1 AND is_active = true
        FOR UPDATE`,
      [subscriptionId],
    )
    const row = rows[0]
    if (!row) {
      throw new HttpError(404, 'اشتراک دستگاه پیدا نشد یا غیرفعال است', { code: 'not_found' })
    }
    if (row.user_id && userId && String(row.user_id) !== String(userId)) {
      throw new HttpError(403, 'دسترسی تغییر تنظیمات این دستگاه مجاز نیست', { code: 'forbidden' })
    }
    if (!secretsEqual(manageSecret, row.manage_secret_hash)) {
      throw new HttpError(403, 'دسترسی تغییر تنظیمات این دستگاه مجاز نیست', { code: 'forbidden' })
    }

    await client.query(
      `UPDATE push_subscriptions
          SET user_id = coalesce(user_id, $2),
              last_seen_at = now(),
              updated_at = now()
        WHERE id = $1`,
      [subscriptionId, userId],
    )

    await replaceTopicPreferences(client, subscriptionId, cleanPrefs)
    return {
      subscriptionId: String(subscriptionId),
      preferences: await loadPreferences(client, subscriptionId),
    }
  })
}

/**
 * غیرفعال‌سازی اشتراک دستگاه.
 */
export async function deactivatePushSubscription({ subscriptionId, manageSecret }) {
  if (!subscriptionId || !manageSecret) {
    throw new HttpError(422, 'شناسهٔ اشتراک و کلید مدیریت برای لغو اشتراک لازم است', {
      code: 'validation_failed',
    })
  }
  const { rows } = await query(
    'SELECT id, manage_secret_hash FROM push_subscriptions WHERE id = $1 LIMIT 1',
    [subscriptionId],
  )
  const row = rows[0]
  if (!row) return { deactivated: false }
  if (!secretsEqual(manageSecret, row.manage_secret_hash)) {
    throw new HttpError(403, 'دسترسی لغو اشتراک این دستگاه مجاز نیست', { code: 'forbidden' })
  }
  await query(
    `UPDATE push_subscriptions
        SET is_active = false,
            user_id = NULL,
            device_token = 'revoked:' || id::text || ':' || left(token_hash, 16),
            web_subscription = CASE WHEN platform = 'web' THEN '{}'::jsonb ELSE NULL END,
            manage_secret_hash = repeat('0', 64),
            updated_at = now()
      WHERE id = $1`,
    [subscriptionId],
  )
  return { deactivated: true }
}
