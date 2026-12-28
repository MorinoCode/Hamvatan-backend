import { z } from 'zod'
import { config } from '../../config.js'
import { HttpError } from '../../lib/httpError.js'
import { requireStepUp } from '../../lib/authGuard.js'
import { csvCell } from '../../lib/csv.js'
import { reportGuard } from '../../lib/reportGuard.js'
import { parseQuery, pickString } from '../../lib/queryParams.js'
import { creativeTypeSlug } from '../../lib/placements.js'
import { ID_PATTERN } from './shared.js'

const reportQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  campaignId: z.string().regex(ID_PATTERN).optional(),
})

function parseCalendarDateMs(isoDay) {
  const ms = Date.parse(`${isoDay}T00:00:00Z`)
  if (Number.isNaN(ms)) return Number.NaN
  return new Date(ms).toISOString().slice(0, 10) === isoDay ? ms : Number.NaN
}

function reportFilters(request) {
  const parsed = parseQuery(reportQuerySchema, {
    from: pickString(request.query.from),
    to: pickString(request.query.to),
    campaignId: pickString(request.query.campaignId),
  })
  const to = parsed.to ?? new Date().toISOString().slice(0, 10)
  const from = parsed.from ?? new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10)
  const fromMs = parseCalendarDateMs(from)
  const toMs = parseCalendarDateMs(to)
  if (Number.isNaN(fromMs)) {
    throw new HttpError(422, 'تاریخ شروع معتبر نیست', {
      code: 'validation_failed',
      fields: { from: 'تاریخ شروع معتبر نیست' },
    })
  }
  if (Number.isNaN(toMs)) {
    throw new HttpError(422, 'تاریخ پایان معتبر نیست', {
      code: 'validation_failed',
      fields: { to: 'تاریخ پایان معتبر نیست' },
    })
  }
  if (toMs < fromMs) {
    throw new HttpError(422, 'بازه تاریخ معتبر نیست', {
      code: 'validation_failed',
      fields: { from: 'تاریخ شروع باید قبل از پایان باشد' },
    })
  }
  if (toMs - fromMs > 366 * 86_400_000) {
    throw new HttpError(422, 'بازه تاریخ حداکثر ۳۶۶ روز مجاز است', {
      code: 'validation_failed',
      fields: { to: 'بازه گزارش حداکثر یک سال (۳۶۶ روز) است' },
    })
  }
  return { from, to, campaignId: parsed.campaignId }
}

async function loadReport(request) {
  const filters = reportFilters(request)
  const params = [filters.from, filters.to]
  let campaignFilter = ''
  if (filters.campaignId) {
    params.push(filters.campaignId)
    campaignFilter = `AND s.campaign_id = $${params.length}`
  }
  const base = `FROM ad_stats_daily s WHERE s.day BETWEEN $1::date AND $2::date ${campaignFilter}`

  const cacheKey = `${filters.from}|${filters.to}|${filters.campaignId ?? ''}`
  const result = await reportGuard.run(cacheKey, async (client) => {
    const totalsRows = await client.query(
      `SELECT COALESCE(sum(s.impressions), 0)::bigint AS impressions,
              COALESCE(sum(s.clicks), 0)::bigint AS clicks ${base}`,
      params,
    )
    const series = await client.query(
      `SELECT s.day::text AS day, sum(s.impressions)::bigint AS impressions,
              sum(s.clicks)::bigint AS clicks
         ${base} GROUP BY s.day ORDER BY s.day`,
      params,
    )
    const campaigns = await client.query(
      `SELECT cp.id, cp.name, a.name AS advertiser_name,
              sum(s.impressions)::bigint AS impressions, sum(s.clicks)::bigint AS clicks
         FROM ad_stats_daily s
         JOIN ad_campaigns cp ON cp.id = s.campaign_id
         JOIN advertisers a ON a.id = cp.advertiser_id
        WHERE s.day BETWEEN $1::date AND $2::date ${campaignFilter}
        GROUP BY cp.id, cp.name, a.name
        ORDER BY impressions DESC, cp.id DESC`,
      params,
    )
    const placements = await client.query(
      `SELECT p.code, p.label_fa,
              sum(s.impressions)::bigint AS impressions, sum(s.clicks)::bigint AS clicks
         FROM ad_stats_daily s
         JOIN ad_placements p ON p.id = s.placement_id
        WHERE s.day BETWEEN $1::date AND $2::date ${campaignFilter}
        GROUP BY p.code, p.label_fa
        ORDER BY impressions DESC, p.code`,
      params,
    )
    const creatives = await client.query(
      `SELECT cr.id, cr.title, cr.type, cp.id AS campaign_id, cp.name AS campaign_name,
              sum(s.impressions)::bigint AS impressions, sum(s.clicks)::bigint AS clicks
         FROM ad_stats_daily s
         JOIN ad_creatives cr ON cr.id = s.creative_id
         JOIN ad_campaigns cp ON cp.id = s.campaign_id
        WHERE s.day BETWEEN $1::date AND $2::date ${campaignFilter}
        GROUP BY cr.id, cr.title, cr.type, cp.id, cp.name
        ORDER BY impressions DESC, cr.id`,
      params,
    )
    const integrity = await client.query(
      `SELECT campaign_id, sum(deduped)::int AS deduped, sum(capped)::int AS capped
         FROM ad_event_integrity
        WHERE day BETWEEN $1::date AND $2::date
        GROUP BY campaign_id`,
      params.slice(0, 2),
    )
    const revenue = await client.query(
      `SELECT p.code, p.label_fa,
              count(*)::int AS deals,
              COALESCE(sum(r.agreed_amount), 0)::numeric AS amount
         FROM ad_requests r
         JOIN ad_placements p ON p.code = r.placement_code
        WHERE r.status = 'approved'
          AND r.reviewed_at::date BETWEEN $1::date AND $2::date
        GROUP BY p.code, p.label_fa
        ORDER BY amount DESC, p.code`,
      params.slice(0, 2),
    )

    return {
      totalsRows: totalsRows.rows,
      series: series.rows,
      campaigns: campaigns.rows,
      placements: placements.rows,
      creatives: creatives.rows,
      integrity: integrity.rows,
      revenue: revenue.rows,
    }
  })

  const { totalsRows, series, campaigns, placements, creatives, integrity, revenue } = result
  const impressions = Number(totalsRows[0].impressions)
  const clicks = Number(totalsRows[0].clicks)
  const integrityByCampaign = new Map(
    integrity.map((row) => [String(row.campaign_id), Number(row.deduped) + Number(row.capped)]),
  )
  return {
    from: filters.from,
    to: filters.to,
    campaignId: filters.campaignId ?? null,
    totals: {
      impressions,
      clicks,
      ctr: impressions ? Number(((clicks / impressions) * 100).toFixed(2)) : 0,
    },
    series: series.map((row) => ({
      day: row.day,
      impressions: Number(row.impressions),
      clicks: Number(row.clicks),
    })),
    campaigns: campaigns.map((row) => {
      const campaignImpressions = Number(row.impressions)
      const campaignClicks = Number(row.clicks)
      const ctr = campaignImpressions
        ? Number(((campaignClicks / campaignImpressions) * 100).toFixed(2))
        : 0
      const rejected = integrityByCampaign.get(String(row.id)) ?? 0
      return {
        id: String(row.id),
        name: row.name,
        advertiserName: row.advertiser_name,
        impressions: campaignImpressions,
        clicks: campaignClicks,
        ctr,
        rejectedEvents: rejected,
        suspicious: rejected > 0 || (campaignImpressions >= 200 && ctr >= 15),
      }
    }),
    placements: placements.map((row) => ({
      code: row.code,
      label: row.label_fa,
      impressions: Number(row.impressions),
      clicks: Number(row.clicks),
      ctr: Number(row.impressions)
        ? Number(((Number(row.clicks) / Number(row.impressions)) * 100).toFixed(2))
        : 0,
    })),
    creatives: creatives.map((row) => ({
      id: String(row.id),
      title: row.title ?? '',
      type: creativeTypeSlug(row.type),
      campaignId: String(row.campaign_id),
      campaignName: row.campaign_name,
      impressions: Number(row.impressions),
      clicks: Number(row.clicks),
      ctr: Number(row.impressions)
        ? Number(((Number(row.clicks) / Number(row.impressions)) * 100).toFixed(2))
        : 0,
    })),
    revenue: {
      total: revenue.reduce((sum, row) => sum + Number(row.amount), 0),
      byPlacement: revenue.map((row) => ({
        code: row.code,
        label: row.label_fa,
        deals: Number(row.deals),
        amount: Number(row.amount),
      })),
    },
  }
}

export function registerAdminReportRoutes(app) {
  app.get(
    '/reports/ads',
    { config: { rateLimit: config.rateLimits.adReport } },
    async (request) => loadReport(request),
  )

  app.get(
    '/reports/ads/export.csv',
    { config: { rateLimit: config.rateLimits.adReportExport }, preHandler: requireStepUp() },
    async (request, reply) => {
      const report = await loadReport(request)
      const escape = (value) => csvCell(value)
      const format = (value) =>
        typeof value === 'number'
          ? Number.isInteger(value)
            ? String(value)
            : value.toFixed(2)
          : String(value)
      const lines = [
        ['day', 'impressions', 'clicks', 'ctr'].map(escape).join(','),
        ...report.series.map((row) => {
          const impressions = Number(row.impressions)
          const clicks = Number(row.clicks)
          return [row.day, impressions, clicks, impressions ? (clicks / impressions) * 100 : 0]
            .map((value) => escape(format(value)))
            .join(',')
        }),
        '',
        ['campaign', 'impressions', 'clicks', 'ctr', 'rejected_events'].map(escape).join(','),
        ...report.campaigns.map((row) =>
          [row.name, row.impressions, row.clicks, row.ctr, row.rejectedEvents]
            .map(escape)
            .join(','),
        ),
        '',
        ['creative', 'campaign', 'impressions', 'clicks', 'ctr'].map(escape).join(','),
        ...report.creatives.map((row) =>
          [row.title || row.id, row.campaignName, row.impressions, row.clicks, row.ctr]
            .map(escape)
            .join(','),
        ),
        '',
        ['placement', 'deals', 'revenue'].map(escape).join(','),
        ...report.revenue.byPlacement.map((row) =>
          [row.label, row.deals, row.amount].map(escape).join(','),
        ),
      ]
      reply.header('Content-Type', 'text/csv; charset=utf-8')
      reply.header(
        'Content-Disposition',
        `attachment; filename="ad-report-${report.from}-${report.to}.csv"`,
      )
      return `\uFEFF${lines.join('\n')}`
    },
  )
}
