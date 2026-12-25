import { createHash, createHmac, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { config } from '../config.js'
import { query } from '../db/pool.js'
import { recordAdEventSuppressed } from '../lib/metrics.js'
import { HttpError } from '../lib/httpError.js'
import { isOriginAllowed } from '../lib/origin.js'
import { parseBody, parseQuery, pickString, SLUG_PATTERN } from '../lib/queryParams.js'
import { normalizeAddressForRateLimit } from '../lib/rateLimitKey.js'
import { toAdItem } from '../lib/serialize.js'
import { sanitizePlainText } from '../lib/sanitize.js'

// تبلیغات: انتخاب آگهی برای یک جایگاه + ثبت رویداد نمایش/کلیک.
// تصمیم «کدام آگهی نمایش داده شود» کامل سمت سرور است (بازه کمپین، وضعیت،
// وزن جایگاه)؛ فرانت‌اند فقط همان چیزی را که گرفته رندر می‌کند.

// هر دو شکل درخواست پذیرفته می‌شود:
//   ?placement=news-top          → Ad[]            (یک جایگاه؛ سازگار با کلاینت‌های قبلی)
//   ?placements=news-top,jobs-top → { [code]: Ad[] } (دسته‌ای؛ چند AdSlot با یک درخواست)
//   بدون هیچ‌کدام                    → { [code]: Ad[] } (همهٔ جایگاه‌های فعال، یک درخواست)
const MAX_BATCH_PLACEMENTS = 24

const adsQuerySchema = z.object({
  placement: z.string().regex(SLUG_PATTERN, 'جایگاه تبلیغ معتبر نیست').optional(),
  placements: z.string().max(600, 'فهرست جایگاه‌ها خیلی بلند است').optional(),
  limit: z.coerce.number().int().min(1).max(10).optional(),
})

const adEventSchema = z.object({
  adId: z
    .any()
    .transform((value) => String(value ?? '').trim())
    .refine((value) => /^\d{1,18}$/.test(value), 'شناسه آگهی معتبر نیست'),
  // فرانت‌اند فعلاً نمی‌فرستد؛ اگر آمد، رویداد به همان جایگاه نسبت داده می‌شود.
  placement: z.string().regex(SLUG_PATTERN, 'جایگاه تبلیغ معتبر نیست').optional(),
})

const EVENT_TABLES = { impression: 'ad_impressions', click: 'ad_clicks' }

async function findPlacement(code) {
  const { rows } = await query(
    'SELECT id, code, max_items FROM ad_placements WHERE code = $1 AND is_active',
    [code],
  )
  const placement = rows[0]
  if (!placement) throw new HttpError(404, 'چنین جایگاه تبلیغی وجود ندارد', { code: 'placement_not_found' })
  return placement
}

/** مسیر صفحه‌ای که رویداد در آن رخ داده؛ فقط از مبدأهای مجاز پذیرفته می‌شود. */
function requestPath(request) {
  const referer = request.headers.referer
  if (typeof referer !== 'string') return null

  try {
    const url = new URL(referer)
    if (!isOriginAllowed(url.origin)) return null
    return sanitizePlainText(`${url.pathname}${url.search}`).slice(0, 300)
  } catch {
    return null
  }
}

/** `a,b,c` → `['a','b','c']`؛ فاصله و تکرار حذف می‌شوند. */
function batchPlacementCodes(raw) {
  return [...new Set(raw.split(',').map((code) => code.trim()).filter(Boolean))]
}

/**
 * آگهی همهٔ جایگاه‌های خواسته‌شده در یک کوئری (`codes === null` یعنی همه).
 * خروجی همیشه شیء است تا هر AdSlot فقط کلید خودش را بردارد.
 *
 * جایگاهی که فعال نیست یا آگهی ندارد، آرایهٔ خالی می‌گیرد (نه ۴۰۴): یک جایگاه
 * خاموش نباید تبلیغ‌های بقیهٔ صفحه را هم از کار بیندازد. مسیر تک‌جایگاهی
 * (`?placement=`) مثل قبل برای جایگاه ناشناخته ۴۰۴ می‌دهد.
 *
 * بهینه‌سازی: `max_items` در SQL با `ROW_NUMBER()` پیاده‌سازی شده تا
 * تمام ردیف‌ها واکشی نشوند. `random()` جایگزین شده با چرخش تصادفی
 * تصادفی-تصمیم‌گیرنده (deterministic) بر اساس `creative_id + روز جاری` تا
 * اندیس‌گذاری و کش بهینه بمانند.
 */
async function adsBoard(codes) {
  const { rows } = await query(
    `WITH ranked AS (
       SELECT p.code AS placement_code, p.max_items,
              cr.id, cr.type, cr.title, cr.description, cr.sponsor,
              cr.image_url, cr.image_width, cr.image_height,
              cr.target_url, cr.cta_label,
              ROW_NUMBER() OVER (
                PARTITION BY p.code
                ORDER BY cr.priority DESC, cp.weight DESC,
                         -- چرخش تصادفی-تصمیم‌گیرنده: هشِ creative_id + تاریخ جاری
                         md5(cr.id::text || current_date::text)
              ) AS rn
         FROM ad_placements p
         JOIN ad_creative_placements cp ON cp.placement_id = p.id
         JOIN active_ad_creatives cr ON cr.id = cp.creative_id
        WHERE p.is_active AND ($1::text[] IS NULL OR p.code = ANY($1::text[]))
     )
     SELECT placement_code, max_items, id, type, title, description, sponsor,
            image_url, image_width, image_height, target_url, cta_label
     FROM ranked
    WHERE rn <= max_items
    ORDER BY placement_code, rn`,
    [codes],
  )

  const board = {}
  if (codes) for (const code of codes) board[code] = [] // جایگاه بی‌آگهی هم کلید دارد

  // جایگاهی که مدیر در پنل خاموش کرده `null` می‌گیرد (نه آرایهٔ خالی): سایت با
  // `null` کل قاب را پنهان می‌کند، ولی با `[]` جای‌خالی «اینجا جای تبلیغ شماست» را نشان می‌دهد.
  const { rows: inactive } = await query(
    'SELECT code FROM ad_placements WHERE NOT is_active AND ($1::text[] IS NULL OR code = ANY($1::text[]))',
    [codes],
  )
  for (const row of inactive) board[row.code] = null
  for (const row of rows) {
    const bucket = (board[row.placement_code] ??= [])
    // rn محدودیت max_items را در SQL تضمین کرده؛ باز هم بررسی می‌کنیم برای اطمینان
    if (bucket.length < row.max_items) bucket.push(toAdItem(row, row.placement_code))
  }
  return board
}

async function resolvePlacementId(creativeId, placementCode) {
  if (placementCode) {
    const { rows } = await query(
      `SELECT p.id
         FROM ad_creative_placements cp
         JOIN ad_placements p ON p.id = cp.placement_id
        WHERE cp.creative_id = $1 AND p.code = $2 AND p.is_active`,
      [creativeId, placementCode],
    )
    return rows[0]?.id ?? null
  }

  const { rows } = await query(
    `SELECT cp.placement_id
       FROM ad_creative_placements cp
       JOIN ad_placements p ON p.id = cp.placement_id
      WHERE cp.creative_id = $1 AND p.is_active
      ORDER BY cp.placement_id
      LIMIT 1`,
    [creativeId],
  )
  return rows[0]?.placement_id ?? null
}

const AD_DEDUPE_SECRET = process.env.AD_DEDUPE_SECRET?.trim() || randomBytes(32).toString('hex')

/** کلید dedupe: یک بازدید (IP/64 + آگهی + جایگاه + نوع) با HMAC کلیددار تا IP قابل بازگشت نباشد. */
function dedupeKey({ ip, creativeId, placementId, kind }) {
  const addr = normalizeAddressForRateLimit(ip)
  return createHmac('sha256', AD_DEDUPE_SECRET)
    .update(`${addr}|${creativeId}|${placementId}|${kind}`)
    .digest('hex')
}

/**
 * کلید را رزرو می‌کند؛ true یعنی رویداد تازه است. ردیف منقضی دوباره رزرو می‌شود،
 * پس زدن در حافظه یا شمارش بی‌پایان لازم نیست.
 */
async function claimEventSlot(key) {
  const { rows } = await query(
    `INSERT INTO ad_event_dedupe (dedupe_key, expires_at)
     VALUES ($1, now() + make_interval(mins => $2::int))
     ON CONFLICT (dedupe_key) DO UPDATE
        SET expires_at = EXCLUDED.expires_at
      WHERE ad_event_dedupe.expires_at < now()
     RETURNING dedupe_key`,
    [key, Math.max(1, config.ads.eventDedupWindowMinutes)],
  )
  return rows.length > 0
}

/** شمارش رویدادهای ردشده برای علامت‌گذاری ناهنجاری در گزارش روزانه. */
async function noteSuppressed(campaignId, reason) {
  const column = reason === 'capped' ? 'capped' : 'deduped'
  await query(
    `INSERT INTO ad_event_integrity (campaign_id, day, ${column})
     VALUES ($1, current_date, 1)
     ON CONFLICT (campaign_id, day) DO UPDATE
        SET ${column} = ad_event_integrity.${column} + 1,
            updated_at = now()`,
    [campaignId],
  )
  recordAdEventSuppressed({ reason })
}

async function campaignEventsToday(campaignId) {
  const { rows } = await query(
    `SELECT (SELECT count(*) FROM ad_impressions WHERE campaign_id = $1 AND occurred_at >= date_trunc('day', now()))
          + (SELECT count(*) FROM ad_clicks      WHERE campaign_id = $1 AND occurred_at >= date_trunc('day', now())) AS used`,
    [campaignId],
  )
  // هر دو زیرکوئری count(*) دارند؛ نتیجه همیشه یک ردیف عددی است.
  return Number(rows[0].used)
}

async function recordAdEvent(request, kind) {
  const { adId, placement } = parseBody(adEventSchema, request.body)

  const { rows } = await query(
    `SELECT cr.id, cr.campaign_id, cr.is_active,
            cp.advertiser_id, cp.status, cp.starts_at, cp.ends_at
       FROM ad_creatives cr
       JOIN ad_campaigns cp ON cp.id = cr.campaign_id
       WHERE cr.id = $1 AND cr.deleted_at IS NULL`,
    [adId],
  )

  const creative = rows[0]
  if (!creative) throw new HttpError(404, 'آگهی پیدا نشد', { code: 'ad_not_found' })

  // رویداد برای آگهی غیرفعال یا کمپین خارج از بازه ثبت نمی‌شود؛ پاسخ موفق است
  // تا کلاینت رفتار متفاوتی لازم نداشته باشد.
  const now = Date.now()
  const running =
    creative.is_active &&
    creative.status === 'active' &&
    new Date(creative.starts_at).getTime() <= now &&
    new Date(creative.ends_at).getTime() > now
  if (!running) return { ok: true, recorded: false }

  const placementId = await resolvePlacementId(creative.id, placement)
  if (!placementId) return { ok: true, recorded: false }

  const table = EVENT_TABLES[kind]

  // dedupe پنجره‌ای پیش از count(*) روزانه تا اسپم تکراری بار شمارش نسازد.
  const fresh = await claimEventSlot(
    dedupeKey({ ip: request.ip, creativeId: creative.id, placementId, kind }),
  )
  if (!fresh) {
    await noteSuppressed(creative.campaign_id, 'deduped')
    return { ok: true, recorded: false, deduped: true }
  }

  // سقف روزانه هر کمپین: مازاد ذخیره نمی‌شود ولی شمرده می‌شود تا ناهنجاری معلوم شود.
  const dailyCap = config.ads.eventDailyCapPerCampaign
  if (dailyCap > 0 && (await campaignEventsToday(creative.campaign_id)) >= dailyCap) {
    await noteSuppressed(creative.campaign_id, 'capped')
    return { ok: true, recorded: false, suppressed: 'daily_cap' }
  }

  const values = [
    creative.id,
    creative.campaign_id,
    placementId,
    creative.advertiser_id,
    requestPath(request),
  ]
  const insert = () =>
    query(
      `INSERT INTO ${table} (creative_id, campaign_id, placement_id, advertiser_id, path)
       VALUES ($1, $2, $3, $4, $5)`,
      values,
    )

  try {
    await insert()
  } catch (error) {
    // جدول‌ها پارتیشن ماهانه‌اند؛ اگر پارتیشن این ماه نبود یک بار ساخته و تکرار می‌شود.
    request.log.warn({ err: error }, 'ثبت رویداد تبلیغ شکست خورد؛ ساخت پارتیشن و تلاش دوباره')
    await query('SELECT ensure_ad_event_partition(now()::date)')
    await insert()
  }

  return { ok: true, recorded: true }
}

export async function adsRoutes(app) {
  app.addHook('onSend', async (request, reply) => {
    // تبلیغ‌ها از پنل مدیریت عوض می‌شوند؛ رفرش سایت باید همیشه آخرین وضعیت را
    // نشان دهد. `no-cache` یعنی «ذخیره کن ولی هر بار قبل از استفاده اعتبارسنجی کن».
    // (بدون max-age، مرورگر پاسخ تازه را برای چند ثانیه سرو می‌کرد و ویرایش پنل
    // روی رفرش هم دیده نمی‌شد.)
    if (request.method === 'GET') {
      // ETag مبتنی بر هشِ محتوای آگهی‌ها برای اعتبارسنجی مشروط (سازگار با weak/multi-tag).
      const etag = reply.getHeader('ETag')
      if (etag && reply.statusCode === 200) {
        const ifNoneMatch = String(request.headers['if-none-match'] ?? '')
        const normalized = String(etag).replace(/^W\//i, '')
        const matched =
          ifNoneMatch.trim() === '*' ||
          ifNoneMatch
            .split(',')
            .map((t) => t.trim().replace(/^W\//i, ''))
            .includes(normalized)
        if (matched) {
          reply.header('Cache-Control', 'no-cache')
          reply.code(304)
          return ''
        }
      }
      reply.header('Cache-Control', 'no-cache')
    } else {
      reply.header('Cache-Control', 'no-store')
    }
  })

  app.get('/', async (request, reply) => {
    const {
      placement: placementCode,
      placements: placementsParam,
      limit: requestedLimit,
    } = parseQuery(adsQuerySchema, {
      placement: pickString(request.query.placement),
      placements: pickString(request.query.placements),
      limit: pickString(request.query.limit),
    })

    // random() فقط بین آگهی‌های هم‌اولویت چرخش می‌دهد؛ اولویت تجاری همیشه مقدم است.

    if (placementCode) {
      const placement = await findPlacement(placementCode)
      const limit = requestedLimit
        ? Math.min(requestedLimit, placement.max_items)
        : placement.max_items
      // adsBoard برای هر کد درخواستی کلید (آرایه، احتمالاً خالی) می‌سازد.
      const board = await adsBoard([placement.code])
      const ads = board[placement.code].slice(0, limit)
      reply.header('ETag', `"${createHash('sha256').update(JSON.stringify(ads)).digest('hex').slice(0, 32)}"`)
      return ads
    }

    const codes = placementsParam ? batchPlacementCodes(placementsParam) : null
    if (codes && codes.length === 0) {
      throw new HttpError(422, 'پارامترهای درخواست معتبر نیست', {
        code: 'invalid_query',
        fields: { placements: 'دست‌کم یک جایگاه بفرستید' },
      })
    }
    if (codes && codes.length > MAX_BATCH_PLACEMENTS) {
      throw new HttpError(422, 'پارامترهای درخواست معتبر نیست', {
        code: 'invalid_query',
        fields: { placements: `حداکثر ${MAX_BATCH_PLACEMENTS} جایگاه در هر درخواست` },
      })
    }
    const invalid = (codes ?? []).find((code) => !SLUG_PATTERN.test(code))
    if (invalid) {
      throw new HttpError(422, 'پارامترهای درخواست معتبر نیست', {
        code: 'invalid_query',
        fields: { placements: `جایگاه تبلیغ معتبر نیست: ${invalid}` },
      })
    }

    const board = await adsBoard(codes)
    if (!requestedLimit) {
      reply.header('ETag', `"${createHash('sha256').update(JSON.stringify(board)).digest('hex').slice(0, 32)}"`)
      return board
    }
    const limited = Object.fromEntries(
      Object.entries(board).map(([code, ads]) => [code, ads ? ads.slice(0, requestedLimit) : null]),
    )
    reply.header('ETag', `"${createHash('sha256').update(JSON.stringify(limited)).digest('hex').slice(0, 32)}"`)
    return limited
  })

  // نمایش با IntersectionObserver (۵۰٪ دید، یک بار در هر بازدید صفحه) ثبت می‌شود.
  app.post(
    '/impressions',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (request) => recordAdEvent(request, 'impression'),
  )

  app.post(
    '/clicks',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (request) => recordAdEvent(request, 'click'),
  )
}
