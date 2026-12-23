import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { query, withTransaction } from '../db/pool.js'
import { HttpError } from './httpError.js'
import {
  boundedText,
  emailField,
  moneyField,
  optionalBoundedText,
  optionalHttpUrl,
  optionalSlugField,
  phoneField,
  priceFieldErrors,
  slugField,
} from './listingSubmission.js'

// مدیریت آگهی مهمان با همان توکن پیگیری. مالکیت فقط با توکن UUID اثبات می‌شود؛
// هیچ ایمیل/شماره‌ای برای بازیابی لازم نیست و توکن در پاسخ‌ها تکرار نمی‌شود.
//
// قواعد:
// - ویرایش محتوای آگهی منتشرشده آن را به صف بازبینی برمی‌گرداند (جلوگیری از
//   «طعمه و تغییر» بعد از تأیید)؛ آگهی بسته/رد‌شده قابل ویرایش نیست.
// - تمدید فقط برای آگهی فعال یا منقضی و حداکثر یک بار در ۲۴ ساعت، با همان
//   محتوای تأییدشده (بازبینی لازم ندارد).
// - بستن با `closed_at` ثبت می‌شود و آگهی را از ویوهای عمومی خارج می‌کند؛
//   تمدید آگهی بسته ممکن نیست.

export const RENEWAL_DAYS = 30
const RENEWAL_THROTTLE_HOURS = 24

export const LISTING_TABLES = {
  job: 'job_ads',
  classified: 'classified_ads',
}

const EMPLOYMENT_TYPES = {
  'full-time': 'full_time',
  'part-time': 'part_time',
  remote: 'remote',
  internship: 'internship',
  temporary: 'temporary',
}

const jobEditSchema = z.object({
  title: boundedText(3, 120, 'عنوان'),
  description: boundedText(10, 2000, 'توضیحات'),
  categorySlug: slugField,
  citySlug: optionalSlugField,
  employmentType: z.enum(Object.keys(EMPLOYMENT_TYPES), { error: 'نوع همکاری معتبر نیست' }),
  companyName: boundedText(2, 120, 'نام کارفرما'),
  contactEmail: emailField,
  contactPhone: phoneField,
  applyUrl: optionalHttpUrl(2048, 'نشانی درخواست'),
  salaryMin: moneyField,
  salaryMax: moneyField,
})

const classifiedEditSchema = z.object({
  title: boundedText(3, 120, 'عنوان'),
  description: boundedText(10, 2000, 'توضیحات'),
  categorySlug: slugField,
  citySlug: optionalSlugField,
  priceType: z.enum(['fixed', 'negotiable', 'free', 'per_month'], {
    error: 'نوع قیمت معتبر نیست',
  }),
  priceAmount: moneyField,
  contactName: boundedText(2, 120, 'نام تماس'),
  contactEmail: emailField,
  contactPhone: phoneField,
})

function tableFor(kind) {
  const table = LISTING_TABLES[kind]
  if (!table) throw new Error(`نوع آگهی پشتیبانی‌نشده: ${kind}`)
  return table
}

export function invalidToken() {
  return new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
}

function conflict(message, code) {
  return new HttpError(409, message, { code })
}

function toIso(value) {
  return value ? new Date(value).toISOString() : null
}

function numberOrNull(value) {
  return value === null || value === undefined ? null : Number(value)
}

/** ردیف خام مدیریت آگهی؛ `client` برای قفل تراکنشی قابل تزریق است. */
export async function loadManagedRow(kind, token, client = { query }, { forUpdate = false } = {}) {
  const table = tableFor(kind)
  const { rows } =
    kind === 'job'
      ? await client.query(
          `SELECT j.id, j.title, j.description, j.status, j.created_at, j.expires_at,
                  j.closed_at, j.renewed_at, j.contact_email, j.contact_phone, j.company_name,
                  j.employment_type::text AS employment_type, j.apply_url,
                  j.salary_min, j.salary_max, j.duplicate_of,
                  j.manage_token_expires_at,
                  c.slug AS category_slug, c.name_fa AS category_label,
                  l.slug AS city_slug, l.name_fa AS city_label
             FROM ${table} j
             JOIN job_categories c ON c.id = j.category_id
             LEFT JOIN locations l ON l.id = j.location_id
            WHERE j.public_token = $1${forUpdate ? ' FOR UPDATE OF j' : ''}`,
          [token],
        )
      : await client.query(
          `SELECT a.id, a.title, a.description, a.status, a.created_at, a.expires_at,
                  a.closed_at, a.renewed_at, a.contact_name, a.contact_phone,
                  a.contact_email, a.price_amount, a.price_type::text AS price_type,
                  a.currency, a.duplicate_of,
                  a.manage_token_expires_at,
                  c.slug AS category_slug, c.name_fa AS category_label,
                  l.slug AS city_slug, l.name_fa AS city_label
             FROM ${table} a
             JOIN classified_categories c ON c.id = a.category_id
             LEFT JOIN locations l ON l.id = a.location_id
            WHERE a.public_token = $1${forUpdate ? ' FOR UPDATE OF a' : ''}`,
          [token],
        )

  if (!rows[0]) throw invalidToken()

  const row = rows[0]
  // BUG-03-09: Check if management token has expired
  if (row.manage_token_expires_at && new Date(row.manage_token_expires_at).getTime() <= Date.now()) {
    throw new HttpError(410, 'لینک مدیریت منقضی شده است. برای دریافت لینک جدید، ایمیل خود را بررسی کنید.', {
      code: 'manage_token_expired',
      expiredAt: row.manage_token_expires_at,
    })
  }

  return row
}

/**
 * Rotate the management token for a listing.
 * Called when user clicks the emailed manage link or requests rotation.
 */
export async function rotateManagementToken(kind, token) {
  const table = tableFor(kind)
  const newToken = randomUUID()
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) // 30 days

  await withTransaction(async (client) => {
    const row = await loadManagedRow(kind, token, client, { forUpdate: true })
    if (row.closed_at) throw conflict('این آگهی بسته شده است و لینک آن قابل تمدید نیست', 'listing_closed')
    if (row.status === 'rejected') {
      throw conflict('این آگهی رد شده است و لینک آن قابل تمدید نیست', 'listing_rejected')
    }

    const { rows } = await client.query(
      `UPDATE ${table}
          SET public_token = $1,
              manage_token_expires_at = $2,
              updated_at = now()
        WHERE id = $3
        RETURNING id`,
      [newToken, expiresAt, row.id],
    )
    if (!rows[0]) throw invalidToken()
  })

  return { token: newToken, expiresAt: expiresAt.toISOString() }
}

/**
 * پاسخ عمومی صفحهٔ مدیریت. توکن و ایمیل فقط برای همین صفحه برمی‌گردند تا فرم
 * ویرایش پیش‌پر شود؛ در هیچ فهرست/پاسخ دیگری نمی‌آیند.
 */
export function managedListingResponse(row, kind) {
  const closed = Boolean(row.closed_at)
  const renewable = !closed && (row.status === 'active' || row.status === 'expired')

  const content =
    kind === 'job'
      ? {
          title: row.title,
          description: row.description,
          categorySlug: row.category_slug,
          citySlug: row.city_slug ?? '',
          employmentType:
            Object.entries(EMPLOYMENT_TYPES).find(([, value]) => value === row.employment_type)?.[0] ??
            row.employment_type,
          companyName: row.company_name ?? '',
          contactEmail: row.contact_email ?? '',
          contactPhone: row.contact_phone ?? '',
          applyUrl: row.apply_url ?? '',
          salaryMin: numberOrNull(row.salary_min),
          salaryMax: numberOrNull(row.salary_max),
        }
      : {
          title: row.title,
          description: row.description,
          categorySlug: row.category_slug,
          citySlug: row.city_slug ?? '',
          priceType: row.price_type,
          priceAmount: numberOrNull(row.price_amount),
          currency: row.currency ?? 'SEK',
          contactName: row.contact_name ?? '',
          contactEmail: row.contact_email ?? '',
          contactPhone: row.contact_phone ?? '',
        }

  return {
    kind,
    title: row.title,
    status: row.status,
    createdAt: toIso(row.created_at),
    categoryLabel: row.category_label ?? '',
    cityLabel: row.city_label ?? '',
    companyName: kind === 'job' ? (row.company_name ?? '') : undefined,
    duplicate: row.duplicate_of !== null && row.duplicate_of !== undefined,
    expiresAt: toIso(row.expires_at),
    closedAt: toIso(row.closed_at),
    renewedAt: toIso(row.renewed_at),
    renewalDays: RENEWAL_DAYS,
    canEdit: !closed && row.status !== 'rejected',
    canRenew: renewable,
    content,
  }
}

async function resolveCategory(kind, slug, client) {
  const table = kind === 'job' ? 'job_categories' : 'classified_categories'
  const { rows } = await client.query(`SELECT id FROM ${table} WHERE slug = $1 AND is_active`, [
    slug,
  ])
  if (!rows[0]) {
    throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', {
      code: 'validation_failed',
      fields: { categorySlug: 'این دسته وجود ندارد یا غیرفعال است' },
    })
  }
  return rows[0].id
}

async function resolveCity(slug, client) {
  if (!slug) return null
  const { rows } = await client.query('SELECT id FROM locations WHERE slug = $1 AND is_active', [
    slug,
  ])
  if (!rows[0]) {
    throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', {
      code: 'validation_failed',
      fields: { citySlug: 'این شهر وجود ندارد یا غیرفعال است' },
    })
  }
  return rows[0].id
}

function parseEditBody(kind, body) {
  // هر دو مسیر فراخوان، body را از parseBody (آبجکت) می‌دهند.
  const result = (kind === 'job' ? jobEditSchema : classifiedEditSchema).safeParse(body)
  if (result.success) return result.data

  const fields = {}
  for (const issue of result.error.issues) {
    const key = issue.path[0]
    if (typeof key === 'string' && !fields[key]) fields[key] = issue.message
  }
  throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}

export async function editManagedListing(kind, token, body) {
  const payload = parseEditBody(kind, body)
  const table = tableFor(kind)

  if (kind === 'job') {
    if (payload.salaryMin !== null && payload.salaryMax !== null && payload.salaryMin > payload.salaryMax) {
      throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', {
        code: 'validation_failed',
        fields: { salaryMin: 'حداقل حقوق نباید بیشتر از حداکثر باشد' },
      })
    }
  } else {
    const priceErrors = priceFieldErrors(payload)
    if (priceErrors) {
      throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', {
        code: 'validation_failed',
        fields: priceErrors,
      })
    }
  }

  await withTransaction(async (client) => {
    const row = await loadManagedRow(kind, token, client, { forUpdate: true })
    if (row.closed_at) throw conflict('این آگهی بسته شده است و قابل ویرایش نیست', 'listing_closed')
    if (row.status === 'rejected') {
      throw conflict('این آگهی رد شده است و قابل ویرایش نیست', 'listing_rejected')
    }

    const categoryId = await resolveCategory(kind, payload.categorySlug, client)
    const locationId = await resolveCity(payload.citySlug, client)

    const params = [
      row.id,
      payload.title,
      payload.description,
      categoryId,
      locationId,
      ...(kind === 'job' ? [
        EMPLOYMENT_TYPES[payload.employmentType],
        payload.companyName,
        payload.contactEmail,
        payload.applyUrl,
        payload.salaryMin,
        payload.salaryMax,
        payload.contactPhone,
      ] : [
        payload.priceType,
        payload.priceAmount,
        payload.contactName,
        payload.contactEmail,
        payload.contactPhone,
      ]),
    ]

    // اگر آگهی منقضی شده، تاریخ انقضا را به‌روز رسانی می‌کنیم تا پس از تأیید مجدد نمایش داده شود.
    let expiresAtClause = ''
    if (row.expires_at && row.expires_at <= new Date()) {
      params.push(RENEWAL_DAYS)
      expiresAtClause = `, expires_at = now() + ($${params.length}::int * interval '1 day')`
    }
    const setClause = kind === 'job'
      ? `SET title = $2, description = $3, category_id = $4, location_id = $5,
          employment_type = $6, company_name = $7, contact_email = $8,
          apply_url = $9, salary_min = $10, salary_max = $11, contact_phone = $12,
          status = 'pending_review', reviewed_at = NULL, reviewed_by = NULL,
          version = version + 1, updated_at = now()${expiresAtClause}`
      : `SET title = $2, description = $3, category_id = $4, location_id = $5,
          price_type = $6, price_amount = $7, contact_name = $8,
          contact_email = $9, contact_phone = $10,
          status = 'pending_review', reviewed_at = NULL, reviewed_by = NULL,
          version = version + 1, updated_at = now()${expiresAtClause}`

    await client.query(
      `UPDATE ${tableFor(kind)} ${setClause} WHERE id = $1`,
      params,
    )
  })

  return managedListingResponse(await loadManagedRow(kind, token), kind)
}

export async function renewManagedListing(kind, token) {
  const table = tableFor(kind)

  await withTransaction(async (client) => {
    const row = await loadManagedRow(kind, token, client, { forUpdate: true })
    if (row.closed_at) throw conflict('این آگهی بسته شده است و قابل تمدید نیست', 'listing_closed')
    if (row.status !== 'active' && row.status !== 'expired') {
      throw conflict('فقط آگهی منتشرشده یا منقضی قابل تمدید است', 'not_renewable')
    }

    const { rows: throttle } = await client.query(
      `SELECT renewed_at > now() - ($2::int * interval '1 hour') AS too_soon
         FROM ${table} WHERE id = $1`,
      [row.id, RENEWAL_THROTTLE_HOURS],
    )
    if (throttle[0]?.too_soon) {
      throw new HttpError(429, 'این آگهی به‌تازگی تمدید شده است؛ کمی بعد دوباره تلاش کنید', {
        code: 'renew_too_soon',
      })
    }

    // تمدید آگهی: published_at را هم به‌روز می‌کنیم تا در مرتب‌سازی keyset بالا بیاید.
    await client.query(
      `UPDATE ${table}
          SET status = 'active',
              published_at = now(),
              expires_at = LEAST(
                greatest(coalesce(expires_at, now()), now()) + ($2::int * interval '1 day'),
                now() + interval '90 days'
              ),
              renewed_at = now(), updated_at = now()
        WHERE id = $1`,
      [row.id, RENEWAL_DAYS],
    )
  })

  return managedListingResponse(await loadManagedRow(kind, token), kind)
}

export async function closeManagedListing(kind, token) {
  const table = tableFor(kind)

  await withTransaction(async (client) => {
    const row = await loadManagedRow(kind, token, client, { forUpdate: true })
    if (row.status === 'rejected') {
      throw conflict('این آگهی رد شده است و قابل بستن نیست', 'listing_rejected')
    }
    if (row.closed_at) return

    await client.query(
      `UPDATE ${table}
          SET status = 'expired', closed_at = now(), updated_at = now()
        WHERE id = $1`,
      [row.id],
    )
  })

  return managedListingResponse(await loadManagedRow(kind, token), kind)
}
