import { z } from 'zod'
import { query } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { recordAudit } from '../../lib/audit.js'
import { parseBody, parseQuery, pickString, SLUG_PATTERN } from '../../lib/queryParams.js'
import { toAdminPlacement } from '../../lib/serialize.js'
import { booleanField, text, unprocessable } from './shared.js'

const placementPatchSchema = z.object({
  label: text(120).refine((value) => value.length >= 2, 'برچسب باید حداقل ۲ نویسه باشد').optional(),
  maxItems: z.coerce.number().int().min(1).max(10).optional(),
  isActive: booleanField.optional(),
  basePrice: z
    .union([z.number(), z.string(), z.null()])
    .transform((value) => (value === null || value === '' ? null : Number(value)))
    .refine(
      (value) => value === null || (Number.isFinite(value) && value >= 0 && value <= 99_999_999),
      'قیمت هفتگی معتبر نیست',
    )
    .optional(),
  monthlyPrice: z
    .union([z.number(), z.string(), z.null()])
    .transform((value) => (value === null || value === '' ? null : Number(value)))
    .refine(
      (value) => value === null || (Number.isFinite(value) && value >= 0 && value <= 99_999_999),
      'قیمت ماهانه معتبر نیست',
    )
    .optional(),
})

const capacityRangeSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'تاریخ شروع معتبر نیست').optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'تاریخ پایان معتبر نیست').optional(),
})

const CAPACITY_MAX_DAYS = 92
const CAPACITY_DEFAULT_DAYS = 30

function parseDateSpan(request, defaultDays) {
  const range = parseQuery(capacityRangeSchema, {
    from: pickString(request.query.from),
    to: pickString(request.query.to),
  })
  const from = range.from ?? new Date().toISOString().slice(0, 10)
  const fromDate = new Date(`${from}T00:00:00Z`)
  if (Number.isNaN(fromDate.getTime())) throw unprocessable({ from: 'تاریخ شروع معتبر نیست' })
  const to =
    range.to ??
    new Date(fromDate.getTime() + (defaultDays - 1) * 86_400_000).toISOString().slice(0, 10)
  const toDate = new Date(`${to}T00:00:00Z`)
  if (Number.isNaN(toDate.getTime())) throw unprocessable({ to: 'تاریخ پایان معتبر نیست' })
  if (toDate < fromDate) throw unprocessable({ to: 'پایان بازه نباید قبل از شروع باشد' })
  const spanDays = Math.round((toDate.getTime() - fromDate.getTime()) / 86_400_000) + 1
  if (spanDays > CAPACITY_MAX_DAYS) {
    throw unprocessable({ to: `بازه حداکثر ${CAPACITY_MAX_DAYS} روز است` })
  }
  return { from, to, spanDays }
}

export function registerAdminPlacementRoutes(app) {
  app.get('/placements', async () => {
    const { rows } = await query(
      `SELECT p.id, p.code, p.label_fa, p.max_items, p.is_active, p.base_price, p.monthly_price,
              (SELECT count(DISTINCT cpl.creative_id)::int
                 FROM ad_creative_placements cpl
                 JOIN active_ad_creatives cr ON cr.id = cpl.creative_id
                WHERE cpl.placement_id = p.id) AS live_ads,
              (SELECT count(*)::int FROM ad_creative_placements cpl WHERE cpl.placement_id = p.id) AS total_ads,
              COALESCE(
                (SELECT jsonb_object_agg(r.type::text, jsonb_build_object(
                          'aspectRatio', r.aspect_ratio,
                          'minWidth', r.min_width,
                          'minHeight', r.min_height,
                          'tolerance', r.tolerance))
                   FROM ad_placement_image_rules r
                  WHERE r.placement_id = p.id),
                '{}'::jsonb
              ) AS image_rules
         FROM ad_placements p
        ORDER BY p.id`,
    )
    return rows.map(toAdminPlacement)
  })

  app.get('/placements/capacity', async (request) => {
    const { from, to, spanDays } = parseDateSpan(request, CAPACITY_DEFAULT_DAYS)

    const { rows } = await query(
      `SELECT p.code, p.label_fa, p.max_items, p.is_active, (d.day::date)::text AS day,
              (SELECT count(*)::int
                 FROM ad_creative_placements cpl
                 JOIN ad_creatives cr ON cr.id = cpl.creative_id
                 JOIN ad_campaigns cp ON cp.id = cr.campaign_id
                WHERE cpl.placement_id = p.id
                  AND cr.is_active
                  AND cr.deleted_at IS NULL
                  AND cp.status = 'active'
                  AND cp.starts_at < (((d.day::date + 1)::timestamp) AT TIME ZONE 'UTC')
                  AND cp.ends_at > ((d.day::date::timestamp) AT TIME ZONE 'UTC')) AS booked
         FROM ad_placements p
         CROSS JOIN generate_series($1::date, $2::date, '1 day') AS d(day)
        ORDER BY p.id, d.day`,
      [from, to],
    )

    const byCode = new Map()
    for (const row of rows) {
      let entry = byCode.get(row.code)
      if (!entry) {
        entry = {
          code: row.code,
          label: row.label_fa,
          maxItems: Number(row.max_items),
          isActive: row.is_active,
          peakBooked: 0,
          fullDays: 0,
          days: [],
        }
        byCode.set(row.code, entry)
      }
      const booked = Number(row.booked)
      const full = booked >= entry.maxItems
      entry.days.push({ date: row.day, booked, full })
      entry.peakBooked = Math.max(entry.peakBooked, booked)
      if (full) entry.fullDays += 1
    }

    return { from, to, days: spanDays, placements: [...byCode.values()] }
  })

  app.get('/placements/calendar', async (request) => {
    const { from, to, spanDays } = parseDateSpan(request, CAPACITY_DEFAULT_DAYS)

    const [{ rows: placements }, { rows: bars }] = await Promise.all([
      query('SELECT code, label_fa, max_items FROM ad_placements ORDER BY id'),
      query(
        `SELECT p.code, cp.id AS campaign_id, cp.name, cp.starts_at, cp.ends_at,
                a.name AS advertiser_name, cr.id AS creative_id, cr.title
           FROM ad_placements p
           JOIN ad_creative_placements cpl ON cpl.placement_id = p.id
           JOIN ad_creatives cr ON cr.id = cpl.creative_id
                               AND cr.is_active AND cr.deleted_at IS NULL
           JOIN ad_campaigns cp ON cp.id = cr.campaign_id AND cp.status = 'active'
           JOIN advertisers a ON a.id = cp.advertiser_id
          WHERE cp.starts_at < ($2::date + 1)
            AND cp.ends_at > $1::date
          ORDER BY p.id, cp.starts_at, cr.id`,
        [from, to],
      ),
    ])

    return {
      from,
      to,
      days: spanDays,
      placements: placements.map((placement) => ({
        code: placement.code,
        label: placement.label_fa,
        maxItems: Number(placement.max_items),
        bars: bars
          .filter((bar) => bar.code === placement.code)
          .map((bar) => ({
            campaignId: String(bar.campaign_id),
            creativeId: String(bar.creative_id),
            name: bar.name,
            title: bar.title ?? '',
            advertiserName: bar.advertiser_name,
            startsAt: bar.starts_at,
            endsAt: bar.ends_at,
          })),
      })),
    }
  })

  app.patch('/placements/:code', async (request) => {
    const code = String(request.params.code)
    if (!SLUG_PATTERN.test(code)) throw new HttpError(404, 'این جایگاه پیدا نشد', { code: 'not_found' })

    const data = parseBody(placementPatchSchema, request.body)

    const hasBasePrice = Object.prototype.hasOwnProperty.call(request.body ?? {}, 'basePrice')
    const hasMonthlyPrice = Object.prototype.hasOwnProperty.call(request.body ?? {}, 'monthlyPrice')
    const { rows: beforeRows } = await query(
      'SELECT id, code, label_fa, max_items, is_active, base_price, monthly_price FROM ad_placements WHERE code = $1',
      [code],
    )
    if (!beforeRows[0]) throw new HttpError(404, 'این جایگاه پیدا نشد', { code: 'not_found' })
    const { rows } = await query(
      `UPDATE ad_placements
          SET label_fa = COALESCE($2, label_fa),
              max_items = COALESCE($3, max_items),
              is_active = COALESCE($4, is_active),
              base_price = CASE WHEN $5::boolean THEN $6 ELSE base_price END,
              monthly_price = CASE WHEN $7::boolean THEN $8 ELSE monthly_price END
        WHERE code = $1
        RETURNING id, code, label_fa, max_items, is_active, base_price, monthly_price`,
      [
        code,
        data.label ?? null,
        data.maxItems ?? null,
        data.isActive ?? null,
        hasBasePrice,
        data.basePrice ?? null,
        hasMonthlyPrice,
        data.monthlyPrice ?? null,
      ],
    )
    if (!rows[0]) throw new HttpError(404, 'این جایگاه پیدا نشد', { code: 'not_found' })
    await recordAudit({
      request,
      action: 'placement.update',
      entityType: 'placement',
      entityId: code,
      before: beforeRows[0],
      after: rows[0],
    })

    return { ...toAdminPlacement(rows[0]), liveAds: 0, totalAds: 0, waiting: 0 }
  })
}
