import { z } from 'zod'
import { query } from '../db/pool.js'
import { HttpError } from '../lib/httpError.js'
import { isNumericId, parseBody, parseCursorQuery } from '../lib/queryParams.js'
import { keysetResponse, publishedAtCursor, scoredCursor, cursorTimestamp } from '../lib/paginatedList.js'
import { decodeCursor, decodeScoredCursor } from '../lib/cursor.js'
import { buildSearch, relevanceScore } from '../lib/search.js'
import { recordSearchQuery } from '../lib/searchStats.js'
import { expiredListingError } from '../lib/listingExpiry.js'
import { toJobItem } from '../lib/serialize.js'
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
import { exchangeEmailTokenForManagementToken, generateEmailManageToken } from '../lib/manageToken.js'
import {
  LISTING_TOKEN_PATTERN,
  boundedText,
  emailField,
  findDuplicate,
  listingReceipt,
  moneyField,
  newListingSlug,
  optionalHttpUrl,
  optionalSlugField,
  slugField,
} from '../lib/listingSubmission.js'

// آگهی‌های کاری فعال. شرط «active + در بازه انتشار/انقضا» در ویو
// `active_job_ads` است؛ اینجا فقط فیلتر دسته و صفحه‌بندی اضافه می‌شود.
// ثبت آگهی از فرم سایت عمومی است (سایت حساب کاربری ندارد) و ردیف
// `pending_review` می‌سازد؛ انتشار فقط پس از تأیید در پنل انجام می‌شود.

// ستون‌های مشترک؛ `description` پارامتر است چون فهرست فقط برش کوتاهی از متن را
// از دیتابیس می‌خواند (پاسخ فهرست متن کامل ۲۰۰۰ نویسه‌ای نمی‌برد).
const COLUMNS = (description) => `
  j.id, j.slug, j.title, ${description} AS description, j.employment_type,
  j.salary_min, j.salary_max, j.salary_currency, j.salary_period,
  j.published_at, j.expires_at, j.company_display_name, j.company_logo_url,
  j.apply_url, j.contact_email,
  c.slug AS category_slug, l.slug AS city_slug,
  COALESCE((
    SELECT json_agg(lang.name_fa ORDER BY lang.name_fa)
      FROM job_ad_languages jl
      JOIN languages lang ON lang.code = jl.language_code
     WHERE jl.job_ad_id = j.id
  ), '[]'::json) AS language_names
`

// فهرست: حداکثر ۲۰۰ نویسه از متن (سریالایزر روی مرز واژه تا ۱۶۰ کوتاه می‌کند).
const LIST_COLUMNS = COLUMNS('left(j.description, 200)')
// جزئیات: متن کامل.
const DETAIL_COLUMNS = COLUMNS('j.description')

// enum دیتابیس با اسلاگ فرانت هم‌نام نیست (full_time ↔ full-time).
const EMPLOYMENT_TYPES = {
  'full-time': 'full_time',
  'part-time': 'part_time',
  remote: 'remote',
  internship: 'internship',
  temporary: 'temporary',
}

const submissionSchema = z.object({
  title: boundedText(3, 120, 'عنوان'),
  description: boundedText(10, 2000, 'توضیحات'),
  categorySlug: slugField,
  citySlug: optionalSlugField,
  employmentType: z.enum(Object.keys(EMPLOYMENT_TYPES), { error: 'نوع همکاری معتبر نیست' }),
  companyName: boundedText(2, 120, 'نام کارفرما'),
  contactEmail: emailField,
  applyUrl: optionalHttpUrl(2048, 'نشانی درخواست'),
  salaryMin: moneyField,
  salaryMax: moneyField,
})

function unprocessable(fields) {
  return new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}

export async function jobsRoutes(app) {
  app.addHook('onSend', async (_request, reply) => {
    // پاسخ‌های خصوصی هدر کش خودشان را دارند.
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
      conditions.push(`c.slug = $${params.length}`)
    }
    if (city) {
      params.push(city)
      conditions.push(`l.slug = $${params.length}`)
    }
    // جست‌وجو سمت سرور با امتیاز ارتباط. متن با `search_vector` (و پیشوند `:*`
    // برای کلمهٔ نیمه‌کاره)، عنوان/کارفرما با ILIKE و شباهت trigram (غلط تایپی).
    // در حالت جست‌وجو ترتیب بر اساس امتیاز است، نه فقط تازگی؛ cursor هم امتیاز
    // را با خود می‌برد تا صفحه‌های بعدی همان ترتیب را ادامه دهند.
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
        `(j.title ILIKE $${likeIndex}
          OR coalesce(j.company_display_name, '') ILIKE $${likeIndex}
          OR j.search_vector @@ to_tsquery('simple', $${tsIndex}))`,
      )
    }
    if (search) {
      scoreSql = relevanceScore({
        vector: 'j.search_vector',
        title: 'j.title',
        tsIndex,
        rawIndex,
        likeIndex,
        bonus: `+ CASE WHEN coalesce(j.company_display_name, '') ILIKE $${likeIndex} THEN 0.1 ELSE 0 END`,
      })
    }
    // فیلترهای صفحه (بدون cursor) برای شمارش اختیاری صفحه‌های دسته×شهر.
    // شمارش فقط با `includeTotal=1` انجام می‌شود؛ فهرست‌های عادی همان قرارداد
    // keyset بدون total را نگه می‌دارند.
    const filterConditions = [...conditions]
    const filterParams = [...params]
    if (cursor) {
      if (search) {
        const { score, createdAt, id } = decodeScoredCursor(cursor)
        params.push(score)
        const scoreIndex = params.length
        params.push(cursorTimestamp(createdAt))
        const atIndex = params.length
        params.push(id)
        conditions.push(
          `(${scoreSql}, j.published_at, j.id) < ($${scoreIndex}::numeric, $${atIndex}::timestamptz, $${params.length}::bigint)`,
        )
      } else {
        const { createdAt, id } = decodeCursor(cursor)
        params.push(createdAt)
        const atIndex = params.length
        params.push(id)
        conditions.push(
          `(j.published_at, j.id) < ($${atIndex}::timestamptz, $${params.length}::bigint)`,
        )
      }
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    params.push(limit + 1)

    const { rows } = await query(
      `SELECT ${LIST_COLUMNS}${scoreSql ? `, ${scoreSql} AS score` : ''}
         FROM active_job_ads j
         JOIN job_categories c ON c.id = j.category_id
         LEFT JOIN locations l ON l.id = j.location_id
        ${where}
        ORDER BY ${scoreSql ? `${scoreSql} DESC, j.published_at DESC` : 'j.published_at DESC'}, j.id DESC
        LIMIT $${params.length}`,
      params,
    )

    const page = keysetResponse(rows, {
      limit,
      map: (row) => toJobItem(row),
      cursorOf: scoreSql ? scoredCursor : publishedAtCursor,
    })

    // آمار جست‌وجو فقط برای صفحهٔ اول؛ ادامهٔ cursor جست‌وجوی تازه نیست.
    if (search && !cursor) {
      void recordSearchQuery({ scope: 'jobs', term: q, category, zero: rows.length === 0 })
    }

    // BUG-03-07: IncludeTotal amplification fix
    // Only allow includeTotal for internal/SSR requests (with x-ssr-request header)
    // This prevents unauthenticated amplification attacks.
    const isInternalRequest = request.headers['x-ssr-request'] === 'true'
    if (!isInternalRequest || request.query?.includeTotal !== '1') return page

    const filterWhere = filterConditions.length ? `WHERE ${filterConditions.join(' AND ')}` : ''
    // شمارش با پارامترهای ساختاریافته (جایگزین regex renumber)
    // filterParams شامل تمام پارامترهای WHERE به ترتیب است.
    // cursorParams شامل پارامترهای cursor است که در شمارش استفاده نمی‌شوند.
    const cursorParamCount = cursor ? (search ? 3 : 2) : 0
    const whereParamCount = filterParams.length - cursorParamCount
    const countParams = filterParams.slice(0, whereParamCount)
    const { rows: counts } = await query(
      `SELECT count(*)::int AS total
         FROM active_job_ads j
         JOIN job_categories c ON c.id = j.category_id
         LEFT JOIN locations l ON l.id = j.location_id
        ${filterWhere}`,
      countParams,
    )
    return { ...page, total: counts[0].total }
  })

  // ثبت آگهی کاری از فرم عمومی سایت. سقف نرخ روی هویت/آی‌پی جلوی اسپم را می‌گیرد
  // و هیچ ردیفی بدون تأیید بازبین منتشر نمی‌شود؛ نویسندهٔ ناشناس null می‌ماند.
  app.post(
    '/',
    {
      config: { rateLimit: { max: 5, timeWindow: '10 minutes' } },
    },
    async (request, reply) => {
      const data = parseBody(submissionSchema, request.body)

      if (data.salaryMin !== null && data.salaryMax !== null && data.salaryMin > data.salaryMax) {
        throw unprocessable({ salaryMin: 'حداقل حقوق نباید بیشتر از حداکثر باشد' })
      }

      const { rows: categories } = await query(
        'SELECT id FROM job_categories WHERE slug = $1 AND is_active',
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
        table: 'job_ads',
        email: data.contactEmail,
        title: data.title,
      })

      // فیلدهای ممتاز (status، published_at، user_id، reviewed_*) هرگز از بدنهٔ
      // درخواست خوانده نمی‌شوند: اسکیمای بالا آن‌ها را حذف می‌کند و این INSERT
      // وضعیت را همیشه literal «pending_review» و نویسنده را فقط از نشست می‌نویسد.
      const { rows } = await query(
        `INSERT INTO job_ads
           (slug, category_id, location_id, title, description, employment_type,
            company_name, contact_email, apply_url, salary_min, salary_max,
            status, duplicate_of, user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                 'pending_review', $12, $13)
         RETURNING id, slug, status, created_at, public_token`,
        [
          newListingSlug(),
          categories[0].id,
          locationId,
          data.title,
          data.description,
          EMPLOYMENT_TYPES[data.employmentType],
          data.companyName,
          data.contactEmail,
          data.applyUrl,
          data.salaryMin,
          data.salaryMax,
          duplicateOf,
          request.authUser?.id ?? null,
        ],
      )

      return reply
        .code(201)
        .send(listingReceipt(rows[0], { kind: 'job', duplicate: duplicateOf !== null }))
    },
  )

  // پیگیری عمومی با همان توکن؛ تماس مستقیم آگهی‌دهنده برنمی‌گردد.
  app.get(
    '/status/:token',
    { config: { rateLimit: config.adRequests.statusRateLimit } },
    async (request, reply) => {
      const token = String(request.params.token)
      if (!LISTING_TOKEN_PATTERN.test(token)) {
        throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
      }

      reply.header('Cache-Control', 'no-store')
      return managedListingResponse(await loadManagedRow('job', token), 'job')
    },
  )

  // ویرایش با همان توکن: محتوای تأییدشده تغییر می‌کند، پس به صف بازبینی
  // برمی‌گردد؛ آگهی بسته/رد‌شده قابل ویرایش نیست.
  app.patch(
    '/status/:token',
    { config: { rateLimit: config.adRequests.statusRateLimit } },
    async (request, reply) => {
      const token = String(request.params.token)
      if (!LISTING_TOKEN_PATTERN.test(token)) throw invalidToken()
      reply.header('Cache-Control', 'no-store')
      return editManagedListing('job', token, request.body)
    },
  )

  // تمدید بدون بازبینی: فقط محتوای تأییدشده، حداکثر یک بار در ۲۴ ساعت.
  app.post(
    '/status/:token/renew',
    { config: { rateLimit: config.adRequests.statusRateLimit } },
    async (request, reply) => {
      const token = String(request.params.token)
      if (!LISTING_TOKEN_PATTERN.test(token)) throw invalidToken()
      reply.header('Cache-Control', 'no-store')
      return renewManagedListing('job', token)
    },
  )

  // بستن: آگهی از فهرست عمومی خارج می‌شود ولی ردیف/تاریخچه حذف نمی‌شود.
  app.post(
    '/status/:token/close',
    { config: { rateLimit: config.adRequests.statusRateLimit } },
    async (request, reply) => {
      const token = String(request.params.token)
      if (!LISTING_TOKEN_PATTERN.test(token)) throw invalidToken()
      reply.header('Cache-Control', 'no-store')
      return closeManagedListing('job', token)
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
      return rotateManagementToken('job', token)
    },
  )

  // درخواست لینک مدیریت از طریق ایمیل: توکن کوتاه‌مدت امضا شده به ایمیل تماس ارسال می‌شود.
  // BUG-03-09: Bearer token hardening - email-based manage link.
  app.post(
    '/status/:token/email-link',
    { config: { rateLimit: config.adRequests.statusRateLimit } },
    async (request, reply) => {
      const token = String(request.params.token)
      if (!LISTING_TOKEN_PATTERN.test(token)) throw invalidToken()
      reply.header('Cache-Control', 'no-store')

      const row = await loadManagedRow('job', token)
      if (!row.contact_email) {
        throw new HttpError(400, 'این آگهی ایمیل تماس ندارد.', { code: 'no_contact_email' })
      }

      const emailToken = generateEmailManageToken(String(row.id), 'job', row.contact_email)
      const manageUrl = `${config.appOrigin}/post-ad/status/job/${emailToken}`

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
      const data = parseBody(z.object({ emailToken: z.string().min(50).max(500) }), request.body)
      reply.header('Cache-Control', 'no-store')

      const result = exchangeEmailTokenForManagementToken(data.emailToken)
      if (!result.valid) {
        throw new HttpError(400, 'لینک ایمیل نامعتبر یا منقضی شده است.', { code: 'invalid_email_token', error: result.error })
      }

      // Find the listing by the token payload to get the new public_token
      // The management token is the new public_token
      return { token: result.managementToken, expiresIn: '30 days' }
    },
  )

  // آگهی‌های مشابه: همان دسته، بدون خود آگهی، تازه‌ترین‌ها (حداکثر ۴).
  // آگهی منقضی هم مجاز است تا صفحهٔ ۴۱۰ بتواند پیشنهادهای زندهٔ همان دسته را
  // نشان دهد؛ آگهی paused/rejected/pending همچنان ۴۰۴ است.
  app.get('/:slug/similar', async (request) => {
    const value = String(request.params.slug)

    const { rows: base } = await query(
      `SELECT j.id, j.category_id
         FROM job_ads j
        WHERE j.slug = $1
          AND (
            (j.status = 'active' AND j.published_at <= now())
            OR j.status = 'expired'
          )`,
      [value],
    )
    const current = base[0]
    if (!current) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })

    const { rows } = await query(
      `SELECT ${LIST_COLUMNS}
         FROM active_job_ads j
         JOIN job_categories c ON c.id = j.category_id
         LEFT JOIN locations l ON l.id = j.location_id
        WHERE j.category_id = $1 AND j.id <> $2
        ORDER BY j.published_at DESC, j.id DESC
        LIMIT 4`,
      [current.category_id, current.id],
    )

    return { items: rows.map((row) => toJobItem(row)) }
  })

  // شناسه در URL فقط slug است؛ شناسه عددی برای پنل/ادمین است.
  app.get('/:slug', async (request) => {
    const value = String(request.params.slug)

    const { rows } = await query(
      `SELECT ${DETAIL_COLUMNS}
         FROM active_job_ads j
         JOIN job_categories c ON c.id = j.category_id
         LEFT JOIN locations l ON l.id = j.location_id
        WHERE j.slug = $1`,
      [value],
    )

    const row = rows[0]
    if (!row) {
      // لینک قدیمی آگهی منقضی نباید ۴۰۴ خالی بدهد: ۴۱۰ با عنوان/دسته برمی‌گردد
      // تا صفحهٔ دوستانه + آگهی‌های مشابه ساخته شود.
      const { rows: expired } = await query(
        `SELECT j.id, j.title, j.expires_at, c.slug AS category_slug
           FROM job_ads j
           JOIN job_categories c ON c.id = j.category_id
          WHERE j.slug = $1
            AND (
              j.status = 'expired'
              OR (j.status = 'active' AND j.published_at <= now()
                  AND j.expires_at IS NOT NULL AND j.expires_at <= now())
            )`,
        [value],
      )
      if (expired[0]) throw expiredListingError('job', expired[0])

      throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
    }

    // صفحه جزئیات متن کامل و راه درخواست را نشان می‌دهد؛ همان مقادیری که پنل ثبت می‌کند.
    return toJobItem(row, { withContact: true, withDescription: true })
  })
}
