import { config } from '../../config.js'
import { query } from '../../db/pool.js'
import { recordAudit } from '../../lib/audit.js'
import { HttpError } from '../../lib/httpError.js'
import { PUBLIC_USER_COLUMNS, ipLimitConfig, toPublicUser } from './helpers.js'

/**
 * صادرات داده‌های شخصی کاربر مطابق مادهٔ ۲۰ GDPR (اتحادیهٔ اروپا / IMY سوئد).
 * هیچ توکن، هش رمز، کلید TOTP یا manage_secret در خروجی قرار نمی‌گیرد.
 */
export function registerAccountExportRoute(app) {
  app.get(
    '/export',
    { config: ipLimitConfig(config.auth.twoFactorRateLimit) },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store')
      if (!request.authUser) {
        throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })
      }

      const userId = request.authUser.id
      const { rows: userRows } = await query(
        `SELECT ${PUBLIC_USER_COLUMNS}, last_login_at, (totp_enabled_at IS NOT NULL) AS two_factor_enabled
           FROM users
          WHERE id = $1 AND status = 'active'`,
        [userId],
      )
      const userRow = userRows[0]
      if (!userRow) throw new HttpError(401, 'حساب پیدا نشد', { code: 'unauthorized' })

      const [
        { rows: socialRows },
        { rows: sessionRows },
        { rows: jobRows },
        { rows: classifiedRows },
        { rows: pushRows },
        { rows: alertRows },
        { rows: bookmarkRows },
        { rows: businessRows },
      ] = await Promise.all([
        query(
          `SELECT provider, provider_email, created_at
             FROM user_identities
            WHERE user_id = $1
            ORDER BY created_at DESC`,
          [userId],
        ),
        query(
          `SELECT id, ip_address, user_agent, created_at, last_used_at, expires_at
             FROM user_sessions
            WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
            ORDER BY last_used_at DESC`,
          [userId],
        ),
        query(
          `SELECT id, slug, title, company_name, status, created_at, published_at, expires_at
             FROM job_ads
            WHERE user_id = $1
            ORDER BY created_at DESC`,
          [userId],
        ),
        query(
          `SELECT id, slug, title, price_type, price_amount, currency, status, created_at, published_at, expires_at
             FROM classified_ads
            WHERE user_id = $1
            ORDER BY created_at DESC`,
          [userId],
        ),
        query(
          `SELECT s.id, s.platform, s.locale, s.is_active, s.created_at,
                  COALESCE(
                    (SELECT json_agg(json_build_object(
                       'channel', p.channel,
                       'categorySlug', p.category_slug,
                       'citySlug', p.city_slug,
                       'q', p.q,
                       'isEnabled', p.is_enabled
                     ) ORDER BY p.id)
                       FROM push_topic_preferences p
                      WHERE p.subscription_id = s.id),
                    '[]'::json
                  ) AS preferences
             FROM push_subscriptions s
            WHERE s.user_id = $1
            ORDER BY s.created_at DESC`,
          [userId],
        ),
        query(
          `SELECT kind, category_slug, q, status, created_at
             FROM saved_search_alerts
            WHERE lower(email) = lower($1)
            ORDER BY created_at DESC`,
          [userRow.email],
        ),
        query(
          `SELECT target_type, target_id, created_at
             FROM user_bookmarks
            WHERE user_id = $1
            ORDER BY created_at DESC`,
          [userId],
        ),
        query(
          `SELECT id, slug, name, submission_status, is_published, created_at, published_at
             FROM companies
            WHERE submitted_by_user_id = $1
            ORDER BY created_at DESC`,
          [userId],
        ),
      ])

      await recordAudit({
        request,
        action: 'account.data_export',
        entityType: 'user',
        entityId: String(userRow.id),
      })

      const payload = {
        exportedAt: new Date().toISOString(),
        account: {
          ...toPublicUser(userRow),
          lastLoginAt: userRow.last_login_at,
          twoFactorEnabled: Boolean(userRow.two_factor_enabled),
        },
        socialIdentities: socialRows.map((row) => ({
          provider: row.provider,
          email: row.provider_email,
          connectedAt: row.created_at,
        })),
        activeSessions: sessionRows.map((row) => ({
          id: String(row.id),
          ipAddress: row.ip_address,
          userAgent: row.user_agent,
          createdAt: row.created_at,
          lastUsedAt: row.last_used_at,
          expiresAt: row.expires_at,
        })),
        listings: {
          jobs: jobRows.map((row) => ({
            id: String(row.id),
            slug: row.slug,
            title: row.title,
            companyName: row.company_name,
            status: row.status,
            createdAt: row.created_at,
            publishedAt: row.published_at,
            expiresAt: row.expires_at,
          })),
          classifieds: classifiedRows.map((row) => ({
            id: String(row.id),
            slug: row.slug,
            title: row.title,
            priceType: row.price_type,
            priceAmount: row.price_amount === null ? null : Number(row.price_amount),
            currency: row.currency,
            status: row.status,
            createdAt: row.created_at,
            publishedAt: row.published_at,
            expiresAt: row.expires_at,
          })),
        },
        pushSubscriptions: pushRows.map((row) => ({
          id: String(row.id),
          platform: row.platform,
          locale: row.locale,
          isActive: Boolean(row.is_active),
          createdAt: row.created_at,
          preferences: row.preferences,
        })),
        savedSearchAlerts: alertRows.map((row) => ({
          kind: row.kind,
          categorySlug: row.category_slug,
          q: row.q,
          status: row.status,
          createdAt: row.created_at,
        })),
        bookmarks: bookmarkRows.map((row) => ({
          targetType: row.target_type,
          targetId: String(row.target_id),
          createdAt: row.created_at,
        })),
        submittedBusinesses: businessRows.map((row) => ({
          id: String(row.id),
          slug: row.slug,
          name: row.name,
          submissionStatus: row.submission_status,
          isPublished: Boolean(row.is_published),
          createdAt: row.created_at,
          publishedAt: row.published_at,
        })),
      }

      reply.header('Content-Disposition', 'attachment; filename="hamvatan-data.json"')
      return payload
    },
  )
}
