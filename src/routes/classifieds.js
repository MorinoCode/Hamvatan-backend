import { z } from 'zod'
import { query, withTransaction } from '../db/pool.js'
import { HttpError } from '../lib/httpError.js'
import { isNumericId, parseBody, parseCursorQuery } from '../lib/queryParams.js'
import { keysetResponse, publishedAtCursor, scoredCursor, cursorTimestamp } from '../lib/paginatedList.js'
import { decodeCursor, decodeScoredCursor } from '../lib/cursor.js'
import { buildSearch, relevanceScore } from '../lib/search.js'
import { recordSearchQuery } from '../lib/searchStats.js'
import { expiredListingError } from '../lib/listingExpiry.js'
import { toClassifiedItem } from '../lib/serialize.js'
import { PUBLIC_REVALIDATE } from '../lib/httpCache.js'
import { config } from '../config.js'
import {
  closeManagedListing,
  editManagedListing,
  invalidToken,
  loadManagedRow,
  managedListingResponse,
  renewManagedListing,
  rotateManagementToken,
} from '../lib/listingManagement.js'
import {
  assertEmailLinkEnabled,
  exchangeEmailTokenForManagementToken,
  generateEmailManageToken,
} from '../lib/manageToken.js'
import {
  LISTING_TOKEN_PATTERN,
  assertImageDimensions,
  boundedText,
  emailField,
  findDuplicate,
  listingReceipt,
  moneyField,
  newListingSlug,
  nullableDimension,
  nullableImageUrl,
  optionalBoundedText,
  optionalSlugField,
  phoneField,
  priceFieldErrors,
  slugField,
} from '../lib/listingSubmission.js'

// آگهی‌های متفرقه فعال؛ شرط وضعیت/انقضا در ویو `active_classified_ads`.
// ثبت آگهی توسط کاربر هم اینجاست: ردیف با وضعیت `pending_review` ساخته می‌شود،
// هیچ‌وقت مستقیم منتشر نمی‌شود و به توکن پیگیری عمومی برمی‌گردد.

// `description` پارامتر است: فهرست فقط برش کوتاهی از متن را از دیتابیس می‌خواند
// و متن کامل ۲۰۰۰ نویسه‌ای در پاسخ فهرست نمی‌رود.
// تصویر: اولین عکس بر اساس sort_order؛ ابعاد برای responsiveImage.
const COLUMNS = (description) => `
  a.id, a.slug, a.title, ${description} AS description,
  a.price_amount, a.price_type, a.currency,
  a.published_at, a.category_slug, l.slug AS city_slug,
  a.contact_name, a.contact_email, a.contact_phone,
  (
    SELECT json_build_object('url', cai.url, 'width', cai.width, 'height', cai.height)
    FROM classified_ad_images cai
    WHERE cai.ad_id = a.id
    ORDER BY cai.sort_order, cai.id
    LIMIT 1
  ) AS image
`

// فهرست: حداکثر ۲۰۰ نویسه از متن (سریالایزر روی مرز واژه تا ۱۶۰ کوتاه می‌کند).
const LIST_COLUMNS = COLUMNS('left(a.description, 200)')
// جزئیات: متن کامل و متادیتای قیمت/انقضا/شهر سوئدی.
const DETAIL_COLUMNS = `${COLUMNS('a.description')}, a.expires_at, a.updated_at, l.name_sv AS city_name_sv, l.county AS city_county`

const submissionSchema = z.object({
  title: boundedText(3, 120, 'عنوان'),
  description: boundedText(10, 2000, 'توضیحات'),
  categorySlug: slugField,
  citySlug: optionalSlugField,
  priceType: z.enum(['fixed', 'negotiable', 'free', 'per_month'], {
    error: 'نوع قیمت معتبر نیست',
  }).default('negotiable'),
  priceAmount: moneyField,
  contactName: boundedText(2, 120, 'نام تماس'),
  contactEmail: emailField,
  contactPhone: phoneField,
  imageUrl: nullableImageUrl,
  imageWidth: nullableDimension,
  imageHeight: nullableDimension,
})

function unprocessable(fields) {
  return new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}

export async function classifiedsRoutes(app) {
  app.addHook('onSend', async (_request, reply) => {
    // پاسخ‌های خصوصی (مثل پیگیری با توکن) کش‌شدنی نیستند و خودشان هدر می‌گذارند.
    if (reply.getHeader('cache-control')) return
    reply.header('Cache-Control', PUBLIC_REVALIDATE)
  })

  // keyset: ادامهٔ فهرست با cursor (published_at DESC, id DESC)، بدون شمارش کل.
  app.get('/', async (request) => {
    const { category, city, limit, cursor, q } = parseCursorQuery(request.query)

    const params = []
    const conditions = []
    if (category) {
      params.push(category)
      conditions.push(`a.category_slug = $${params.length}`)
    }
    if (city) {
      params.push(city)
      conditions.push(`l.slug = $${params.length}`)
    }
    // جست‌وجو سمت سرور با امتیاز ارتباط؛ متن با پیشوند `:*` (کلمهٔ نیمه‌کاره)،
    // عنوان با ILIKE/trigram. cursor در این حالت امتیاز را هم نگه می‌دارد.
    const search = q ? buildSearch(q) : null
    let scoreSql = null
    let tsIndex = 0
    let rawIndex = 0
    let likeIndex = 0
    if (search) {
      params.push(search.tsquery)
      tsIndex = params.length
      params.push(q)
      rawIndex = params.length
      params.push(search.like)
      likeIndex = params.length
      conditions.push(
        `(a.title ILIKE $${likeIndex}
          OR a.search_vector @@ to_tsquery('simple', $${tsIndex}))`,
      )
    }
    if (search) {
      scoreSql = relevanceScore({
        vector: 'a.search_vector',
        title: 'a.title',
        tsIndex,
        rawIndex,
        likeIndex,
      })
    }
    if (cursor) {
      if (search) {
        const { score, createdAt, id } = decodeScoredCursor(cursor)
        params.push(score)
        const scoreIndex = params.length
        params.push(cursorTimestamp(createdAt))
        const atIndex = params.length
        params.push(id)
        conditions.push(
          `(${scoreSql}, a.published_at, a.id) < ($${scoreIndex}::numeric, $${atIndex}::timestamptz, $${params.length}::bigint)`,
        )
      } else {
        const { createdAt, id } = decodeCursor(cursor)
        params.push(createdAt)
        const atIndex = params.length
        params.push(id)
        conditions.push(
          `(a.published_at, a.id) < ($${atIndex}::timestamptz, $${params.length}::bigint)`,
        )
      }
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    params.push(limit + 1)

    const { rows } = await query(
      `SELECT ${LIST_COLUMNS}${scoreSql ? `, ${scoreSql} AS score` : ''}
         FROM active_classified_ads a
         LEFT JOIN locations l ON l.id = a.location_id
        ${where}
        ORDER BY ${scoreSql ? `${scoreSql} DESC, a.published_at DESC` : 'a.published_at DESC'}, a.id DESC
        LIMIT $${params.length}`,
      params,
    )

    const page = keysetResponse(rows, {
      limit,
      map: (row) => toClassifiedItem(row),
      cursorOf: scoreSql ? scoredCursor : publishedAtCursor,
    })

    // آمار جست‌وجو فقط برای صفحهٔ اول؛ ادامهٔ cursor همان جست‌وجو است.
    if (search && !cursor) {
      void recordSearchQuery({ scope: 'classifieds', term: q, category, zero: rows.length === 0 })
    }
    return page
  })

  // ثبت آگهی متفرقه از فرم عمومی سایت (مثل آگهی کاری، بدون نیاز به نشست).
  // سقف نرخ روی هویت/آی‌پی جلوی اسپم را می‌گیرد، نویسندهٔ ناشناس null می‌ماند
  // و تشخیص تکراری فقط علامت می‌زند؛ تصمیم با بازبین است.
  app.post(
    '/',
    {
      config: { rateLimit: { max: 5, timeWindow: '10 minutes' } },
    },
    async (request, reply) => {
      const data = parseBody(submissionSchema, request.body)

      const priceErrors = priceFieldErrors(data)
      if (priceErrors) throw unprocessable(priceErrors)
      const dimensionErrors = assertImageDimensions(data)
      if (dimensionErrors) throw unprocessable(dimensionErrors)

      const { rows: categories } = await query(
        'SELECT id FROM classified_categories WHERE slug = $1 AND is_active',
        [data.categorySlug],
      )
      if (!categories[0]) throw unprocessable({ categorySlug: 'این دسته وجود ندارد یا غیرفعال است' })

      let locationId = null
      if (data.citySlug) {
        const { rows: cities } = await query(
          'SELECT id FROM locations WHERE slug = $1 AND is_active',
          [data.citySlug],
        )
        if (!cities[0]) throw unprocessable({ citySlug: 'این شهر وجود ندارد یا غیرفعال است' })
        locationId = cities[0].id
      }

      const duplicateOf = await findDuplicate({
        query,
        table: 'classified_ads',
        email: data.contactEmail,
        title: data.title,
      })

      const row = await withTransaction(async (client) => {
        const { rows } = await client.query(
          `INSERT INTO classified_ads
             (slug, category_id, location_id, title, description,
              price_amount, price_type, contact_name, contact_email, contact_phone,
              status, duplicate_of, user_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending_review', $11, $12)
           RETURNING id, slug, status, created_at, public_token`,
          [
            newListingSlug(),
            categories[0].id,
            locationId,
            data.title,
            data.description,
            data.priceAmount,
            data.priceType,
            data.contactName,
            data.contactEmail,
            data.contactPhone,
            duplicateOf,
            request.authUser?.id ?? null,
          ],
        )

        const ad = rows[0]
        if (data.imageUrl) {
          // Verify the uploaded image file exists and read real dimensions
          const { stat } = await import('node:fs/promises')
          const path = await import('node:path')
          const { config } = await import('../config.js')
          const { detectImage } = await import('../lib/imageFile.js')

          const fileName = path.basename(data.imageUrl)
          const filePath = path.join(config.uploads.dir, fileName)
          let realWidth = data.imageWidth
          let realHeight = data.imageHeight

          try {
            const info = await stat(filePath)
            if (info.isFile()) {
              const fileBuffer = await import('node:fs/promises').then((fs) => fs.readFile(filePath))
              const image = detectImage(fileBuffer)
              if (image) {
                realWidth = image.width
                realHeight = image.height
              }
            }
          } catch {
            // If file doesn't exist or can't be read, use client-provided dimensions (will be validated by DB constraints)
          }

          await client.query(
            `INSERT INTO classified_ad_images (ad_id, url, width, height, sort_order)
             VALUES ($1, $2, $3, $4, 0)`,
            [ad.id, data.imageUrl, realWidth, realHeight],
          )
        }
        return ad
      })

      // پاسخ حاوی statusToken است؛ هرگز کش نشود.
      reply.header('Cache-Control', 'no-store')
      return reply
        .code(201)
        .send(listingReceipt(row, { kind: 'classified', duplicate: duplicateOf !== null }))
    },
  )

  // پیگیری عمومی با توکن غیرقابل‌حدس؛ هیچ ایمیل/شماره تماسی برنمی‌گردد.
  app.get(
    '/status/:token',
    { config: { rateLimit: config.adRequests.statusRateLimit } },
    async (request, reply) => {
      const token = String(request.params.token)
      if (!LISTING_TOKEN_PATTERN.test(token)) {
        throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
      }

      reply.header('Cache-Control', 'no-store')
      return managedListingResponse(await loadManagedRow('classified', token), 'classified')
    },
  )

  // ویرایش با همان توکن؛ نسخهٔ منتشرشده به صف بازبینی برمی‌گردد.
  app.patch(
    '/status/:token',
    { config: { rateLimit: config.adRequests.statusRateLimit } },
    async (request, reply) => {
      const token = String(request.params.token)
      if (!LISTING_TOKEN_PATTERN.test(token)) throw invalidToken()
      reply.header('Cache-Control', 'no-store')
      return editManagedListing('classified', token, request.body)
    },
  )

  app.post(
    '/status/:token/renew',
    { config: { rateLimit: config.adRequests.statusRateLimit } },
    async (request, reply) => {
      const token = String(request.params.token)
      if (!LISTING_TOKEN_PATTERN.test(token)) throw invalidToken()
      reply.header('Cache-Control', 'no-store')
      return renewManagedListing('classified', token)
    },
  )

  app.post(
    '/status/:token/close',
    { config: { rateLimit: config.adRequests.statusRateLimit } },
    async (request, reply) => {
      const token = String(request.params.token)
      if (!LISTING_TOKEN_PATTERN.test(token)) throw invalidToken()
      reply.header('Cache-Control', 'no-store')
      return closeManagedListing('classified', token)
    },
  )

  // توکن مدیریت جدید (rotation): انقضای توکن قبلی را بررسی می‌کند و توکن جدید صادر می‌کند.
  // BUG-03-09: Bearer token hardening - allow token rotation via email link.
  app.post(
    '/status/:token/rotate',
    { config: { rateLimit: config.adRequests.statusRateLimit } },
    async (request, reply) => {
      const token = String(request.params.token)
      if (!LISTING_TOKEN_PATTERN.test(token)) throw invalidToken()
      reply.header('Cache-Control', 'no-store')
      return rotateManagementToken('classified', token)
    },
  )

  // درخواست لینک مدیریت از طریق ایمیل: توکن کوتاه‌مدت امضا شده به ایمیل تماس ارسال می‌شود.
  // BUG-03-09: Bearer token hardening - email-based manage link.
  app.post(
    '/status/:token/email-link',
    { config: { rateLimit: config.adRequests.statusRateLimit } },
    async (request, reply) => {
      const token = String(request.params.token)
      assertEmailLinkEnabled()
      if (!LISTING_TOKEN_PATTERN.test(token)) throw invalidToken()
      reply.header('Cache-Control', 'no-store')

      const row = await loadManagedRow('classified', token)
      if (!row.contact_email) {
        throw new HttpError(400, 'این آگهی ایمیل تماس ندارد.', { code: 'no_contact_email' })
      }

      const emailToken = generateEmailManageToken(String(row.id), 'classified', row.contact_email)
      const manageUrl = `${config.appOrigin}/post-ad/status/classified/${emailToken}`

      await query(
        `INSERT INTO notification_outbox (recipient, template, payload)
         VALUES ($1, $2, $3::jsonb)`,
        [row.contact_email, 'manage_link', JSON.stringify({ manageUrl, expiresIn: '1 hour' })],
      )

      return { ok: true, message: 'لینک مدیریت به ایمیل تماس ارسال شد.' }
    },
  )

  // تبادل توکن ایمیل برای توکن مدیریت بلندمدت.
  // BUG-03-09: Bearer token hardening - exchange short-lived email token for management token.
  app.post(
    '/status/email-token/exchange',
    { config: { rateLimit: config.adRequests.statusRateLimit } },
    async (request, reply) => {
      assertEmailLinkEnabled()
      const data = parseBody(z.object({ emailToken: z.string().min(50).max(500) }), request.body)
      reply.header('Cache-Control', 'no-store')

      const result = exchangeEmailTokenForManagementToken(data.emailToken)
      if (!result.valid) {
        throw new HttpError(400, 'لینک ایمیل نامعتبر یا منقضی شده است.', { code: 'invalid_email_token', error: result.error })
      }

      return { token: result.managementToken, expiresIn: '30 days' }
    },
  )

  // آگهی‌های مشابه: همان دسته، بدون خود آگهی، تازه‌ترین‌ها (حداکثر ۴).
  // آگهی منقضی هم مجاز است تا صفحهٔ ۴۱۰ بتواند پیشنهادهای زندهٔ همان دسته را
  // نشان دهد؛ آگهی paused/rejected/pending همچنان ۴۰۴ است.
  app.get('/:slug/similar', async (request) => {
    const value = String(request.params.slug)
    const lookupCol = isNumericId(value) ? 'a.id' : 'a.slug'

    const { rows: base } = await query(
      `SELECT a.id, a.category_id
         FROM classified_ads a
        WHERE ${lookupCol} = $1
          AND (
            (a.status = 'active' AND a.published_at <= now())
            OR a.status = 'expired'
          )`,
      [value],
    )
    const current = base[0]
    if (!current) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })

    const { rows } = await query(
      `SELECT ${LIST_COLUMNS}
         FROM active_classified_ads a
         LEFT JOIN locations l ON l.id = a.location_id
        WHERE a.category_id = $1 AND a.id <> $2
        ORDER BY a.published_at DESC, a.id DESC
        LIMIT 4`,
      [current.category_id, current.id],
    )

    return { items: rows.map((row) => toClassifiedItem(row)) }
  })

  // شناسه در URL فقط slug است؛ شناسه عددی برای پنل/ادمین است.
  app.get('/:slug', async (request) => {
    const value = String(request.params.slug)
    const lookupCol = isNumericId(value) ? 'a.id' : 'a.slug'

    const { rows } = await query(
      `SELECT ${DETAIL_COLUMNS}
         FROM active_classified_ads a
         LEFT JOIN locations l ON l.id = a.location_id
        WHERE ${lookupCol} = $1`,
      [value],
    )

    const row = rows[0]
    if (!row) {
      // لینک قدیمی آگهی منقضی نباید ۴۰۴ خالی بدهد: ۴۱۰ با عنوان/دسته برمی‌گردد
      // تا صفحهٔ دوستانه + آگهی‌های مشابه ساخته شود.
      const { rows: expired } = await query(
        `SELECT a.id, a.title, a.expires_at, c.slug AS category_slug
           FROM classified_ads a
           JOIN classified_categories c ON c.id = a.category_id
          WHERE ${lookupCol} = $1
            AND (
              a.status = 'expired'
              OR (a.status = 'active' AND a.published_at <= now()
                  AND a.expires_at IS NOT NULL AND a.expires_at <= now())
            )`,
        [value],
      )
      if (expired[0]) throw expiredListingError('classified', expired[0])

      throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
    }

    // صفحه جزئیات متن کامل و اطلاعات تماس آگهی‌دهنده را نشان می‌دهد؛ فهرست بدون تماس می‌ماند.
    return toClassifiedItem(row, { withContact: true, withDescription: true })
  })
}
