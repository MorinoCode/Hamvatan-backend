import { config } from '../../config.js'
import { query } from '../../db/pool.js'
import { ctrPercent } from '../../lib/adMetrics.js'
import { pickString } from '../../lib/queryParams.js'
import { toAdminPlacement } from '../../lib/serialize.js'
import { NEWS_HAS_SWEDISH } from './shared.js'

export function registerAdminDashboardRoutes(app) {
  app.get('/stats', async (request) => {
    const role = request.authUser?.role ?? 'member'
    const isAdmin = role === 'admin'
    const isModerator = role === 'moderator'
    const isFinance = role === 'finance'

    const includeAdEvents = isAdmin || isFinance
    const [{ rows }, { rows: placementRows }] = await Promise.all([
      query(
        `SELECT
           (SELECT count(*) FROM news_articles WHERE status = 'published')::int AS news,
           (SELECT count(*) FROM news_articles a
             WHERE a.status = 'published' AND ${NEWS_HAS_SWEDISH})::int AS news_swedish,
           (SELECT count(*) FROM job_ads WHERE status = 'active')::int AS jobs,
           (SELECT count(*) FROM classified_ads WHERE status = 'active')::int AS classifieds,
           (SELECT count(*) FROM active_ad_creatives)::int AS live_ads,
           (SELECT count(*) FROM advertisers)::int AS advertisers,
           (SELECT count(*) FROM ad_campaigns WHERE status = 'active')::int AS active_campaigns,
           ${
             includeAdEvents
               ? `(SELECT count(*) FROM ad_impressions WHERE occurred_at >= now() - interval '30 days')::int`
               : '0'
           } AS impressions_30d,
           ${
             includeAdEvents
               ? `(SELECT count(*) FROM ad_clicks WHERE occurred_at >= now() - interval '30 days')::int`
               : '0'
           } AS clicks_30d,
           (SELECT count(*) FROM ad_requests WHERE status IN ('pending', 'needs_info'))::int AS open_ad_requests,
           ((SELECT count(*) FROM job_ads WHERE status = 'pending_review')
             + (SELECT count(*) FROM classified_ads WHERE status = 'pending_review'))::int AS pending_listings,
           (SELECT count(*) FROM content_reports WHERE status = 'open')::int AS open_reports,
           (SELECT count(*) FROM news_articles WHERE status = 'pending')::int AS pending_news,
           (SELECT count(*) FROM notification_outbox WHERE status = 'failed')::int AS failed_emails`,
      ),
      query(
        `WITH placement_counts AS (
           SELECT cpl.placement_id,
                  count(*)::int AS total_ads,
                  count(cr.id)::int AS live_ads
             FROM ad_creative_placements cpl
             LEFT JOIN active_ad_creatives cr ON cr.id = cpl.creative_id
            GROUP BY cpl.placement_id
         ),
         placement_rules AS (
           SELECT r.placement_id,
                  jsonb_object_agg(
                    r.type::text,
                    jsonb_build_object(
                      'aspectRatio', r.aspect_ratio,
                      'minWidth', r.min_width,
                      'minHeight', r.min_height,
                      'tolerance', r.tolerance
                    )
                  ) AS image_rules
             FROM ad_placement_image_rules r
            GROUP BY r.placement_id
         )
         SELECT p.id, p.code, p.label_fa, p.max_items, p.is_active,
                coalesce(pc.live_ads, 0) AS live_ads,
                coalesce(pc.total_ads, 0) AS total_ads,
                coalesce(pr.image_rules, '{}'::jsonb) AS image_rules
           FROM ad_placements p
           LEFT JOIN placement_counts pc ON pc.placement_id = p.id
           LEFT JOIN placement_rules pr ON pr.placement_id = p.id
          ORDER BY p.id`,
      ),
    ])
    const row = rows[0]

    const impressions = includeAdEvents ? Number(row.impressions_30d) : 0
    const clicks = includeAdEvents ? Number(row.clicks_30d) : 0

    return {
      counts: {
        news: isAdmin ? Number(row.news) : 0,
        newsSwedish: isAdmin ? Number(row.news_swedish) : 0,
        jobs: isAdmin || isModerator ? Number(row.jobs) : 0,
        classifieds: isAdmin || isModerator ? Number(row.classifieds) : 0,
        liveAds: isAdmin || isFinance ? Number(row.live_ads) : 0,
        advertisers: isAdmin || isFinance ? Number(row.advertisers) : 0,
        activeCampaigns: isAdmin || isFinance ? Number(row.active_campaigns) : 0,
      },
      events: {
        impressions30d: impressions,
        clicks30d: clicks,
        ctr: ctrPercent(impressions, clicks),
      },
      attention: {
        adRequests: isAdmin || isModerator ? Number(row.open_ad_requests) : 0,
        listings: isAdmin || isModerator ? Number(row.pending_listings) : 0,
        contentReports: isAdmin || isModerator ? Number(row.open_reports) : 0,
        pendingNews: isAdmin ? Number(row.pending_news) : 0,
        failedEmails: isAdmin ? Number(row.failed_emails) : 0,
      },
      placements: isAdmin || isFinance ? placementRows.map(toAdminPlacement) : [],
    }
  })

  // --- زمان‌بندی پایدار و چرخه عمر پارتیشن‌ها -------------------------------
  // وضعیت واقعی jobها از جدول `scheduled_jobs` خوانده می‌شود؛ اگر هیچ اجرایی
  // دیرتر از دو دوره نیامده باشد، `lastFinishedAt` همان سیگنال است.
  app.get('/maintenance', async () => {
    const [{ rows: jobs }, { rows: partitions }] = await Promise.all([
      query(
        `SELECT name, interval_seconds, enabled, next_run_at, last_started_at,
                last_finished_at, last_status, last_duration_ms, last_error,
                locked_until, locked_by
           FROM scheduled_jobs
          ORDER BY name`,
      ),
      query('SELECT month, impressions_exists, clicks_exists, has_stats FROM ad_event_partition_status()'),
    ])

    return {
      scheduler: {
        tickMs: config.maintenance.schedulerTickMs,
        leaseSeconds: config.maintenance.schedulerLeaseSeconds,
      },
      jobs: jobs.map((row) => ({
        name: row.name,
        intervalSeconds: Number(row.interval_seconds),
        enabled: row.enabled,
        nextRunAt: row.next_run_at,
        lastStartedAt: row.last_started_at,
        lastFinishedAt: row.last_finished_at,
        lastStatus: row.last_status,
        lastDurationMs: row.last_duration_ms === null ? null : Number(row.last_duration_ms),
        lastError: row.last_error,
        lockedUntil: row.locked_until,
        lockedBy: row.locked_by,
      })),
      partitions: {
        retentionDays: config.maintenance.adEventRetentionDays,
        monthsAhead: config.maintenance.partitionMonthsAhead,
        months: partitions.map((row) => ({
          month: row.month,
          impressions: row.impressions_exists,
          clicks: row.clicks_exists,
          hasStats: row.has_stats,
        })),
      },
    }
  })


  // جست‌وجوی سراسری مشتری: یک تماس تلفنی نباید ادمین را مجبور کند چهار تب
  // را جدا بگردد. نتایج گروه‌بندی‌شده و با لینک مستقیم برمی‌گردند.
  app.get('/search', async (request) => {
    const q = String(pickString(request.query.q) ?? '').trim()
    if (q.length < 2) return { query: q, results: [] }
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`

    const [{ rows: requests }, { rows: advertisers }, { rows: campaigns }, { rows: ads }] =
      await Promise.all([
        query(
          `SELECT id, advertiser_name, contact_name, title, status
             FROM ad_requests
            WHERE advertiser_name ILIKE $1 ESCAPE '\\'
               OR contact_name ILIKE $1 ESCAPE '\\'
               OR contact_email ILIKE $1 ESCAPE '\\'
               OR contact_phone ILIKE $1 ESCAPE '\\'
               OR title ILIKE $1 ESCAPE '\\'
            ORDER BY created_at DESC
            LIMIT 5`,
          [like],
        ),
        query(
          `SELECT id, name, contact_email, website_url
             FROM advertisers
            WHERE name ILIKE $1 ESCAPE '\\'
               OR contact_email ILIKE $1 ESCAPE '\\'
            ORDER BY name
            LIMIT 5`,
          [like],
        ),
        query(
          `SELECT cp.id, cp.name, cp.status, a.name AS advertiser_name
             FROM ad_campaigns cp
             JOIN advertisers a ON a.id = cp.advertiser_id
            WHERE cp.name ILIKE $1 ESCAPE '\\' OR a.name ILIKE $1 ESCAPE '\\'
            ORDER BY cp.created_at DESC
            LIMIT 5`,
          [like],
        ),
        query(
          `SELECT cr.id, cr.title, cr.sponsor, a.name AS advertiser_name
             FROM ad_creatives cr
             JOIN ad_campaigns cp ON cp.id = cr.campaign_id
             JOIN advertisers a ON a.id = cp.advertiser_id
            WHERE cr.deleted_at IS NULL
              AND (cr.title ILIKE $1 ESCAPE '\\' OR cr.sponsor ILIKE $1 ESCAPE '\\'
                   OR a.name ILIKE $1 ESCAPE '\\')
            ORDER BY cr.updated_at DESC
            LIMIT 5`,
          [like],
        ),
      ])

    const encoded = encodeURIComponent(q)
    return {
      query: q,
      results: [
        ...requests.map((row) => ({
          kind: 'request',
          id: String(row.id),
          label: row.title || row.advertiser_name,
          meta: [row.advertiser_name, row.contact_name, row.status].filter(Boolean).join(' · '),
          href: `/ad-requests?q=${encoded}`,
        })),
        ...advertisers.map((row) => ({
          kind: 'advertiser',
          id: String(row.id),
          label: row.name,
          meta: row.contact_email || row.website_url || 'مشتری',
          href: `/ads?q=${encoded}`,
        })),
        ...campaigns.map((row) => ({
          kind: 'campaign',
          id: String(row.id),
          label: row.name,
          meta: row.advertiser_name,
          href: `/ads?q=${encoded}`,
        })),
        ...ads.map((row) => ({
          kind: 'ad',
          id: String(row.id),
          label: row.title || '(بدون عنوان)',
          meta: row.sponsor || row.advertiser_name,
          href: `/ads?q=${encoded}`,
        })),
      ],
    }
  })
}
