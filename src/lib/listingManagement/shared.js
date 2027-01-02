import { z } from 'zod'
import { HttpError } from '../httpError.js'
import {
  boundedText,
  classifiedImagesField,
  emailField,
  moneyField,
  nullableDimension,
  nullableImageUrl,
  optionalHttpUrl,
  optionalSlugField,
  phoneField,
  slugField,
} from '../listingSubmission.js'

export const RENEWAL_DAYS = 30
export const RENEWAL_THROTTLE_HOURS = 24

export const LISTING_TABLES = {
  job: 'job_ads',
  classified: 'classified_ads',
}

export const EMPLOYMENT_TYPES = {
  'full-time': 'full_time',
  'part-time': 'part_time',
  remote: 'remote',
  internship: 'internship',
  temporary: 'temporary',
}

export const jobEditSchema = z.object({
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

export const classifiedEditSchema = z.object({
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
  imageUrl: nullableImageUrl.optional(),
  imageWidth: nullableDimension.optional(),
  imageHeight: nullableDimension.optional(),
  images: classifiedImagesField,
})

export function tableFor(kind) {
  const table = LISTING_TABLES[kind]
  if (!table) throw new Error(`نوع آگهی پشتیبانی‌نشده: ${kind}`)
  return table
}

export function invalidToken() {
  return new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
}

export function conflict(message, code) {
  return new HttpError(409, message, { code })
}

export function toIso(value) {
  return value ? new Date(value).toISOString() : null
}

export function numberOrNull(value) {
  return value === null || value === undefined ? null : Number(value)
}

export const JOB_SELECT_COLUMNS = `
  j.id, j.slug, j.title, j.description, j.status, j.created_at, j.expires_at,
  j.closed_at, j.renewed_at, j.contact_email, j.contact_phone, j.company_name,
  j.employment_type::text AS employment_type, j.apply_url,
  j.salary_min, j.salary_max, j.duplicate_of,
  j.manage_token_expires_at, j.views_count,
  c.slug AS category_slug, c.name_fa AS category_label,
  l.slug AS city_slug, l.name_fa AS city_label
`

export const CLASSIFIED_SELECT_COLUMNS = `
  a.id, a.slug, a.title, a.description, a.status, a.created_at, a.expires_at,
  a.closed_at, a.renewed_at, a.contact_name, a.contact_phone,
  a.contact_email, a.price_amount, a.price_type::text AS price_type,
  a.currency, a.duplicate_of,
  a.manage_token_expires_at, a.views_count,
  (
    SELECT cai.url
      FROM classified_ad_images cai
     WHERE cai.ad_id = a.id
     ORDER BY cai.sort_order ASC, cai.id ASC
     LIMIT 1
  ) AS image_url,
  COALESCE((
    SELECT json_agg(
      json_build_object('url', cai.url, 'width', cai.width, 'height', cai.height)
      ORDER BY cai.sort_order ASC, cai.id ASC
    )
      FROM classified_ad_images cai
     WHERE cai.ad_id = a.id
  ), '[]'::json) AS images,
  c.slug AS category_slug, c.name_fa AS category_label,
  l.slug AS city_slug, l.name_fa AS city_label
`

export async function loadManagedRow(kind, token, client, { forUpdate = false } = {}) {
  const table = tableFor(kind)
  const { rows } =
    kind === 'job'
      ? await client.query(
          `SELECT ${JOB_SELECT_COLUMNS}
             FROM ${table} j
             JOIN job_categories c ON c.id = j.category_id
             LEFT JOIN locations l ON l.id = j.location_id
            WHERE j.public_token = $1${forUpdate ? ' FOR UPDATE OF j' : ''}`,
          [token],
        )
      : await client.query(
          `SELECT ${CLASSIFIED_SELECT_COLUMNS}
             FROM ${table} a
             JOIN classified_categories c ON c.id = a.category_id
             LEFT JOIN locations l ON l.id = a.location_id
            WHERE a.public_token = $1${forUpdate ? ' FOR UPDATE OF a' : ''}`,
          [token],
        )

  if (!rows[0]) throw invalidToken()

  const row = rows[0]
  if (row.manage_token_expires_at && new Date(row.manage_token_expires_at).getTime() <= Date.now()) {
    throw new HttpError(410, 'لینک مدیریت منقضی شده است. برای دریافت لینک جدید، ایمیل خود را بررسی کنید.', {
      code: 'manage_token_expired',
      expiredAt: row.manage_token_expires_at,
    })
  }

  return row
}

/** ردیف متعلق به کاربر واردشده (محافظت کامل در برابر IDOR با شرط `user_id = $2`). */
export async function loadOwnedRow(kind, id, userId, client, { forUpdate = false } = {}) {
  const table = tableFor(kind)
  if (!/^\d{1,18}$/.test(String(id ?? ''))) throw invalidToken()
  const { rows } =
    kind === 'job'
      ? await client.query(
          `SELECT ${JOB_SELECT_COLUMNS}
             FROM ${table} j
             JOIN job_categories c ON c.id = j.category_id
             LEFT JOIN locations l ON l.id = j.location_id
            WHERE j.id = $1 AND j.user_id = $2${forUpdate ? ' FOR UPDATE OF j' : ''}`,
          [String(id), String(userId)],
        )
      : await client.query(
          `SELECT ${CLASSIFIED_SELECT_COLUMNS}
             FROM ${table} a
             JOIN classified_categories c ON c.id = a.category_id
             LEFT JOIN locations l ON l.id = a.location_id
            WHERE a.id = $1 AND a.user_id = $2${forUpdate ? ' FOR UPDATE OF a' : ''}`,
          [String(id), String(userId)],
        )

  if (!rows[0]) throw invalidToken()
  return rows[0]
}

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
          imageUrl: row.image_url ?? null,
          images: Array.isArray(row.images)
            ? row.images
                .filter((img) => img && img.url)
                .map((img) => ({ url: img.url, width: img.width ?? null, height: img.height ?? null }))
            : row.image_url
              ? [{ url: row.image_url, width: null, height: null }]
              : [],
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

export function ownedListingResponse(row, kind) {
  const base = managedListingResponse(row, kind)
  const closed = Boolean(row.closed_at)
  return {
    id: String(row.id),
    slug: row.slug ?? '',
    ...base,
    viewsCount: Number(row.views_count ?? 0),
    canClose: !closed && row.status !== 'rejected',
  }
}

export async function resolveCategory(kind, slug, client) {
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

export async function resolveCity(slug, client) {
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

export function parseEditBody(kind, body) {
  const result = (kind === 'job' ? jobEditSchema : classifiedEditSchema).safeParse(body)
  if (result.success) return result.data

  const fields = {}
  for (const issue of result.error.issues) {
    const key = issue.path[0]
    if (typeof key === 'string' && !fields[key]) fields[key] = issue.message
  }
  throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
}
