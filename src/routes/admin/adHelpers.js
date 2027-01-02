import { z } from 'zod'
import { query } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { toAdminAd } from '../../lib/serialize.js'
import {
  ID_PATTERN,
  booleanField,
  isoDate,
  nullableDimension,
  nullableImageUrl,
  nullableUrl,
  optionalText,
  placementCodesField,
  priorityField,
  text,
  unprocessable,
  versionField,
} from './validators.js'

export const CREATIVE_TYPES = { banner: 'banner', 'sponsored-card': 'sponsored_card', 'text-link': 'text_link' }
export const CAMPAIGN_STATUSES = ['draft', 'active', 'paused', 'finished', 'archived']
export const AD_STATES = ['live', 'scheduled', 'ended', 'inactive', 'paused', 'draft', 'archived']

// وضعیت نمایش یک آگهی در یک جا؛ هم برای فیلتر SQL و هم برای خروجی JSON.
export const AD_STATE_SQL = `
  CASE
    WHEN cr.deleted_at IS NOT NULL THEN 'archived'
    WHEN NOT cr.is_active THEN 'inactive'
    WHEN cp.status = 'draft' THEN 'draft'
    WHEN cp.status = 'paused' THEN 'paused'
    WHEN cp.status IN ('finished', 'archived') THEN 'ended'
    WHEN cp.starts_at > now() THEN 'scheduled'
    WHEN cp.ends_at <= now() THEN 'ended'
    WHEN NOT EXISTS (SELECT 1 FROM ad_creative_placements cpl WHERE cpl.creative_id = cr.id)
      AND EXISTS (
        SELECT 1 FROM ad_placement_waitlist wl
         WHERE wl.creative_id = cr.id AND wl.status = 'waiting'
      ) THEN 'waiting'
    ELSE 'live'
  END`

export const AD_SELECT = `
  cr.id, cr.type, cr.title, cr.description, cr.sponsor,
  cr.image_url, cr.image_width, cr.image_height,
  cr.target_url, cr.cta_label, cr.priority, cr.is_active,
  cr.version, cr.deleted_at,
  cr.created_at, cr.updated_at,
  cp.id AS campaign_id, cp.name AS campaign_name, cp.status AS campaign_status,
  cp.starts_at, cp.ends_at, cp.budget_total, cp.version AS campaign_version,
  a.id AS advertiser_id, a.name AS advertiser_name,
  a.website_url AS advertiser_website_url, a.contact_email AS advertiser_contact_email,
  ${AD_STATE_SQL} AS state
`

export const creativeBaseSchema = z.object({
  campaignId: z
    .union([z.string(), z.number()])
    .transform((value) => String(value).trim())
    .refine((value) => ID_PATTERN.test(value), 'کمپین معتبر نیست')
    .optional(),
  advertiserName: text(120)
    .refine((value) => value.length >= 2, 'نام مشتری باید حداقل ۲ نویسه باشد')
    .optional(),
  startsAt: isoDate.optional(),
  endsAt: isoDate.optional(),
  type: z.enum(['banner', 'sponsored-card', 'text-link']),
  title: optionalText(200),
  description: optionalText(600),
  sponsor: optionalText(120),
  imageUrl: nullableImageUrl,
  imageWidth: nullableDimension,
  imageHeight: nullableDimension,
  targetUrl: nullableUrl,
  ctaLabel: optionalText(40),
  priority: priorityField,
  isActive: booleanField,
  placementCodes: placementCodesField,
  // اگر جایگاه پر باشد، آگهی به جای خطا در صف انتظار ثبت می‌شود.
  queue: booleanField.optional(),
})

export const creativeSchema = creativeBaseSchema.superRefine((data, ctx) => {
  if (data.campaignId) return
  if (!data.advertiserName) {
    ctx.addIssue({ code: 'custom', path: ['advertiserName'], message: 'نام مشتری را وارد کنید' })
  }
  if (!data.startsAt) {
    ctx.addIssue({ code: 'custom', path: ['startsAt'], message: 'تاریخ شروع نمایش را وارد کنید' })
  }
  if (!data.endsAt) {
    ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'تاریخ پایان نمایش را وارد کنید' })
  }
  if (data.startsAt && data.endsAt && new Date(data.endsAt) <= new Date(data.startsAt)) {
    ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'تاریخ پایان باید بعد از تاریخ شروع باشد' })
  }
})

export const creativePatchSchema = creativeBaseSchema
  .partial()
  .omit({ campaignId: true })
  .extend({ version: versionField })

export function dbCreativeValues(creative) {
  return {
    type: CREATIVE_TYPES[creative.type],
    title: creative.title,
    description: creative.description,
    sponsor: creative.sponsor,
    imageUrl: creative.imageUrl,
    imageWidth: creative.imageWidth,
    imageHeight: creative.imageHeight,
    targetUrl: creative.targetUrl,
    ctaLabel: creative.ctaLabel,
  }
}

export async function resolvePlacementIds(client, codes) {
  const { rows } = await client.query(
    'SELECT id, code, label_fa, allowed_types FROM ad_placements WHERE code = ANY($1::text[])',
    [codes],
  )
  const found = new Set(rows.map((row) => row.code))
  const missing = codes.filter((code) => !found.has(code))
  if (missing.length) {
    throw unprocessable({ placementCodes: `این جایگاه‌ها وجود ندارند: ${missing.join('، ')}` })
  }
  return rows
}

export async function insertPlacements(client, creativeId, placements) {
  const values = []
  const params = []
  placements.forEach((placement, index) => {
    params.push(creativeId, placement.id, placement.weight ?? 1)
    values.push(`($${index * 3 + 1}, $${index * 3 + 2}, $${index * 3 + 3})`)
  })
  await client.query(
    `INSERT INTO ad_creative_placements (creative_id, placement_id, weight) VALUES ${values.join(', ')}`,
    params,
  )
}

export async function loadAd(id) {
  const { rows } = await query(
    `SELECT ${AD_SELECT}
       FROM ad_creatives cr
       JOIN ad_campaigns cp ON cp.id = cr.campaign_id
       JOIN advertisers a ON a.id = cp.advertiser_id
      WHERE cr.id = $1`,
    [id],
  )
  const row = rows[0]
  if (!row) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'ad_not_found' })

  const [{ rows: placements }, { rows: queued }] = await Promise.all([
    query(
      `SELECT p.code
         FROM ad_creative_placements cpl
         JOIN ad_placements p ON p.id = cpl.placement_id
        WHERE cpl.creative_id = $1
        ORDER BY p.code`,
      [id],
    ),
    query(
      `SELECT p.code
         FROM ad_placement_waitlist w
         JOIN ad_placements p ON p.id = w.placement_id
        WHERE w.creative_id = $1 AND w.status = 'waiting'
        ORDER BY p.code`,
      [id],
    ),
  ])
  row.placement_codes = placements.map((item) => item.code)
  row.waitlisted_codes = queued.map((item) => item.code)
  return toAdminAd(row)
}

export async function placementUsage(client, placementId, startsAt, endsAt, excludeAdId = null) {
  const { rows } = await client.query(
    `SELECT p.max_items,
            (SELECT count(*)::int
               FROM ad_creative_placements cpl
               JOIN ad_creatives cr ON cr.id = cpl.creative_id
               JOIN ad_campaigns cp ON cp.id = cr.campaign_id
              WHERE cpl.placement_id = p.id
                AND cr.is_active
                AND cr.deleted_at IS NULL
                AND ($4::bigint IS NULL OR cr.id <> $4::bigint)
                AND cp.status = 'active'
                AND cp.starts_at < $3::timestamptz
                AND cp.ends_at > $2::timestamptz) AS live_ads
       FROM ad_placements p
      WHERE p.id = $1`,
    [placementId, startsAt, endsAt, excludeAdId],
  )
  // شناسهٔ ورودی همیشه از یک ردیف موجود ad_placements آمده است.
  return rows[0]
}

export async function placementAvailability(client, placements, startsAt, endsAt, excludeAdId = null) {
  const result = []
  for (const placement of placements) {
    const usage = await placementUsage(client, placement.id, startsAt, endsAt, excludeAdId)
    // max_items ستون NOT NULL است و live_ads از count(*) می‌آید؛ هیچ‌کدام null نمی‌شوند.
    const maxItems = Number(usage.max_items)
    const booked = Number(usage.live_ads)
    result.push({ ...placement, maxItems, booked, full: booked >= maxItems })
  }
  return result
}
