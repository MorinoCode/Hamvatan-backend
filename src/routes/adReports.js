import { createHash } from 'node:crypto'
import { z } from 'zod'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import { config } from '../config.js'
import { query } from '../db/pool.js'
import { HttpError } from '../lib/httpError.js'
import { parseQuery, pickString } from '../lib/queryParams.js'

// گزارش قابل ارسال به آگهی‌دهنده.
//
// مدیر یک لینک با توکن تصادفی می‌سازد؛ دیتابیس فقط sha256 توکن را نگه می‌دارد،
// پس نشت دیتابیس خودش لینک قابل استفاده نمی‌سازد. لینک بازه/انقضای ثابت دارد و
// فقط آمار همان کمپین را نشان می‌دهد (نام آگهی‌دهنده، بدون تماس یا داده دیگر).

const TOKEN_PATTERN = /^[0-9a-f]{48}$/

const paramsSchema = z.object({
  token: z.string().trim().regex(TOKEN_PATTERN, 'لینک گزارش معتبر نیست'),
})

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// نسخه خوانا برای آگهی‌دهنده؛ لینک مستقیم در مرورگر باز می‌شود و به JS نیاز ندارد.
function renderReportPage(data) {
  const rows = data.series
    .map(
      (row) => `<tr><td dir="ltr">${escapeHtml(row.day)}</td><td>${row.impressions}</td><td>${row.clicks}</td></tr>`,
    )
    .join('')
  return `<!doctype html>
<html lang="fa" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>گزارش کمپین — ${escapeHtml(data.campaign.name)}</title>
<style>
body{font-family:system-ui,Tahoma,sans-serif;background:#f6f7fb;color:#1c2333;margin:0;padding:24px}
main{max-width:760px;margin:0 auto;background:#fff;border:1px solid #e3e6ee;border-radius:12px;padding:24px}
h1{font-size:1.15rem;margin:0 0 4px}.muted{color:#6b7280;font-size:.85rem}
.stats{display:flex;gap:12px;flex-wrap:wrap;margin:18px 0}
.stat{flex:1 1 140px;border:1px solid #e3e6ee;border-radius:10px;padding:12px}
.stat span{display:block;font-size:.75rem;color:#6b7280}.stat strong{font-size:1.4rem}
table{width:100%;border-collapse:collapse;font-size:.85rem}th,td{padding:6px;border-bottom:1px solid #eef0f5;text-align:start}
th{color:#6b7280;font-weight:600}
</style></head><body><main>
<h1>گزارش کمپین «${escapeHtml(data.campaign.name)}»</h1>
<p class="muted">${escapeHtml(data.campaign.advertiserName)} — ${data.days} روز اخیر</p>
<div class="stats">
<div class="stat"><span>نمایش</span><strong>${data.totals.impressions}</strong></div>
<div class="stat"><span>کلیک</span><strong>${data.totals.clicks}</strong></div>
<div class="stat"><span>نرخ کلیک</span><strong>${data.totals.ctr}%</strong></div>
</div>
<table><thead><tr><th>روز</th><th>نمایش</th><th>کلیک</th></tr></thead><tbody>${rows || '<tr><td colspan="3">آماری ثبت نشده است.</td></tr>'}</tbody></table>
<p class="muted">این گزارش خودکار تولید شده و فقط آمار همین کمپین را نشان می‌دهد. Hamvatan.se</p>
</main></body></html>`
}

export async function adReportsRoutes(app) {
  app.addHook('onSend', async (_request, reply) => {
    // لینک ممکن است باطل شود؛ پاسخ نباید در مرورگر یا پروکسی کش شود.
    reply.header('Cache-Control', 'no-store')
    reply.header('X-Robots-Tag', 'noindex, nofollow')
    reply.header('Vary', 'Accept')
  })

  app.get(
    '/:token',
    { config: { rateLimit: { ...config.rateLimits.adReport, keyGenerator: ipRateLimitKey } } },
    async (request, reply) => {
      const { token } = parseQuery(paramsSchema, {
        token: pickString(request.params.token),
      })

      const { rows } = await query(
        `SELECT l.id, l.campaign_id, l.days, l.expires_at,
                cp.name, cp.starts_at, cp.ends_at, a.name AS advertiser_name
           FROM ad_report_links l
           JOIN ad_campaigns cp ON cp.id = l.campaign_id
           JOIN advertisers a ON a.id = cp.advertiser_id
          WHERE l.token_hash = $1
            AND l.revoked_at IS NULL
            AND cp.status IN ('active', 'paused', 'finished')
          LIMIT 1`,
        [sha256(token)],
      )
      const link = rows[0]
      if (!link) throw new HttpError(404, 'این لینک گزارش پیدا نشد', { code: 'not_found' })
      if (new Date(link.expires_at).getTime() <= Date.now()) {
        throw new HttpError(410, 'این لینک گزارش منقضی شده است', { code: 'link_expired' })
      }

      const { rows: totalsRows } = await query(
                  `SELECT COALESCE(sum(impressions), 0)::bigint AS impressions,
                COALESCE(sum(clicks), 0)::bigint AS clicks
           FROM ad_stats_daily
          WHERE campaign_id = $1
            AND day BETWEEN current_date - ($2::int - 1) AND current_date`,
        [link.campaign_id, link.days],
      )
      const { rows: series } = await query(
        `SELECT day::text AS day, impressions::bigint, clicks::bigint
           FROM ad_stats_daily
          WHERE campaign_id = $1
            AND day BETWEEN current_date - ($2::int - 1) AND current_date
          ORDER BY day`,
        [link.campaign_id, link.days],
      )

      // aggregate با COALESCE(...,0) همیشه یک ردیف غیر-null برمی‌گرداند.
      const impressions = Number(totalsRows[0].impressions)
      const clicks = Number(totalsRows[0].clicks)

      const payload = {
        campaign: {
          name: link.name,
          advertiserName: link.advertiser_name,
          startsAt: link.starts_at,
          endsAt: link.ends_at,
        },
        days: Number(link.days),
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
      }

      // مرورگر صفحه خوانا می‌گیرد؛ درخواست‌های داده (یا Accept نامشخص) JSON.
      if (String(request.headers.accept ?? '').includes('text/html')) {
        return reply
          .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'")
          .type('text/html; charset=utf-8')
          .send(renderReportPage(payload))
      }
      return payload
    },
  )
}
