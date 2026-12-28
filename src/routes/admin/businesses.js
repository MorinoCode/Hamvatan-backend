import { query } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { recordAudit } from '../../lib/audit.js'
import { rememberSlug } from '../../lib/slugHistory.js'
import { parseBody, parseQuery, pickString } from '../../lib/queryParams.js'
import { countTotal, listResponse, TOTAL_COLUMN } from '../../lib/paginatedList.js'
import { toAdminBusiness } from '../../lib/serialize.js'
import { parseId, slugifyTitle, uniqueSlug, unprocessable } from './shared.js'
import {
  assertBusinessReferences,
  businessPatchSchema,
  businessPublishSchema,
  businessQuerySchema,
  businessSchema,
} from './contentSchemas.js'

const BUSINESS_SELECT = `
  co.id, co.slug, co.name, co.tagline, co.description,
  co.contact_email, co.contact_phone, co.website_url, co.logo_url,
  co.address, co.maps_url, co.opening_hours, co.instagram_url, co.telegram_url,
  co.submission_status,
  co.is_published, co.published_at, co.created_at, co.updated_at,
  co.category_id, c.name_fa AS category_name,
  co.location_id AS city_id, l.name_fa AS city_name
`

const BUSINESS_FROM_TABLES = `
  companies co
  LEFT JOIN business_categories c ON c.id = co.category_id
  LEFT JOIN locations l ON l.id = co.location_id
`

async function loadBusinessRow(id) {
  const { rows } = await query(
    `SELECT ${BUSINESS_SELECT} FROM ${BUSINESS_FROM_TABLES} WHERE co.id = $1`,
    [id],
  )
  if (!rows[0]) throw new HttpError(404, 'این کسب‌وکار پیدا نشد', { code: 'not_found' })
  return rows[0]
}

async function loadBusiness(id) {
  return toAdminBusiness(await loadBusinessRow(id))
}

export function registerAdminBusinessRoutes(app) {
  // گزینه‌های فرم: دسته‌ها و شهرهای فعال، مستقیم از همان جدول‌های مرجع.
  app.get('/business-options', async () => {
    const [{ rows: categories }, { rows: cities }] = await Promise.all([
      query('SELECT id, slug, name_fa FROM business_categories WHERE is_active ORDER BY sort_order, id'),
      query('SELECT id, slug, name_fa FROM locations WHERE is_active ORDER BY sort_order, id'),
    ])

    return {
      categories: categories.map((row) => ({ id: String(row.id), slug: row.slug, name: row.name_fa })),
      cities: cities.map((row) => ({ id: String(row.id), slug: row.slug, name: row.name_fa })),
    }
  })

  app.get('/businesses', async (request) => {
    const filters = parseQuery(businessQuerySchema, {
      q: pickString(request.query.q),
      category: pickString(request.query.category),
      state: pickString(request.query.state),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const params = []
    const conditions = []

    if (filters.q) {
      params.push(`%${filters.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(co.name ILIKE $${params.length} ESCAPE '\\' OR co.slug ILIKE $${params.length} ESCAPE '\\' OR co.tagline ILIKE $${params.length} ESCAPE '\\')`,
      )
    }
    if (filters.category) {
      params.push(filters.category)
      conditions.push(`c.slug = $${params.length}`)
    }
    if (filters.state) {
      params.push(filters.state === 'published')
      conditions.push(`co.is_published = $${params.length}`)
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const listParams = [...params, filters.limit, filters.offset]
    const { rows } = await query(
      `SELECT ${BUSINESS_SELECT}, ${TOTAL_COLUMN} FROM ${BUSINESS_FROM_TABLES} ${where}
        ORDER BY co.updated_at DESC, co.id DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return listResponse(rows, {
      limit: filters.limit,
      offset: filters.offset,
      map: toAdminBusiness,
      count: countTotal({ from: BUSINESS_FROM_TABLES, where, params }),
    })
  })

  app.post('/businesses', async (request, reply) => {
    const data = parseBody(businessSchema, request.body)
    await assertBusinessReferences(data)

    let slug
    if (data.slug) {
      const { rows } = await query('SELECT 1 FROM companies WHERE slug = $1 LIMIT 1', [data.slug])
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای کسب‌وکار دیگری ثبت شده است' })
      slug = data.slug
    } else {
      slug = await uniqueSlug('companies', slugifyTitle(data.name, 'business'))
    }

    const publishedAt = data.isPublished ? new Date().toISOString() : null

    const { rows } = await query(
      `INSERT INTO companies
         (slug, name, category_id, location_id, tagline, description,
          contact_email, contact_phone, website_url, logo_url,
          address, maps_url, opening_hours, instagram_url, telegram_url,
          is_published, published_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       RETURNING id`,
      [
        slug,
        data.name,
        data.categoryId,
        data.cityId,
        data.tagline,
        data.description,
        data.contactEmail,
        data.contactPhone,
        data.websiteUrl,
        data.logoUrl,
        data.address ?? null,
        data.mapsUrl ?? null,
        data.openingHours ?? null,
        data.instagramUrl ?? null,
        data.telegramUrl ?? null,
        data.isPublished,
        publishedAt,
      ],
    )

    const created = await loadBusiness(rows[0].id)
    await recordAudit({
      request,
      action: 'business.create',
      entityType: 'business',
      entityId: rows[0].id,
      after: created,
    })
    return reply.code(201).send(created)
  })

  app.patch('/businesses/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadBusinessRow(id)
    const raw = request.body ?? {}
    const has = (key) => Object.prototype.hasOwnProperty.call(raw, key)
    const patch = parseBody(businessPatchSchema, raw)

    const merged = {
      name: has('name') ? patch.name : current.name,
      slug: has('slug') ? patch.slug : current.slug,
      categoryId: has('categoryId') ? patch.categoryId : String(current.category_id),
      cityId: has('cityId') ? patch.cityId : current.city_id ? String(current.city_id) : null,
      tagline: has('tagline') ? patch.tagline : current.tagline,
      description: has('description') ? patch.description : current.description,
      contactEmail: has('contactEmail') ? patch.contactEmail : current.contact_email,
      contactPhone: has('contactPhone') ? patch.contactPhone : current.contact_phone,
      websiteUrl: has('websiteUrl') ? patch.websiteUrl : current.website_url,
      logoUrl: has('logoUrl') ? patch.logoUrl : current.logo_url,
      address: has('address') ? patch.address : (current.address ?? null),
      mapsUrl: has('mapsUrl') ? patch.mapsUrl : (current.maps_url ?? null),
      openingHours: has('openingHours') ? patch.openingHours : (current.opening_hours ?? null),
      instagramUrl: has('instagramUrl') ? patch.instagramUrl : (current.instagram_url ?? null),
      telegramUrl: has('telegramUrl') ? patch.telegramUrl : (current.telegram_url ?? null),
      isPublished: has('isPublished') ? patch.isPublished : current.is_published,
    }

    await assertBusinessReferences(merged)

    let slug = merged.slug
    if (!slug) {
      slug = await uniqueSlug('companies', slugifyTitle(merged.name, 'business'), id)
    } else if (slug !== current.slug) {
      const { rows } = await query('SELECT 1 FROM companies WHERE slug = $1 AND id <> $2::bigint LIMIT 1', [
        slug,
        id,
      ])
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای کسب‌وکار دیگری ثبت شده است' })
    }

    const publishedAt = merged.isPublished
      ? current.published_at ?? new Date().toISOString()
      : current.published_at

    await query(
      `UPDATE companies
          SET name = $2,
              slug = $3,
              category_id = $4,
              location_id = $5,
              tagline = $6,
              description = $7,
              contact_email = $8,
              contact_phone = $9,
              website_url = $10,
              logo_url = $11,
              address = $12,
              maps_url = $13,
              opening_hours = $14,
              instagram_url = $15,
              telegram_url = $16,
              is_published = $17,
              published_at = $18,
              submission_status = CASE WHEN $17 THEN 'approved' ELSE submission_status END,
              updated_at = now()
        WHERE id = $1`,
      [
        id,
        merged.name,
        slug,
        merged.categoryId,
        merged.cityId,
        merged.tagline,
        merged.description,
        merged.contactEmail,
        merged.contactPhone,
        merged.websiteUrl,
        merged.logoUrl,
        merged.address,
        merged.mapsUrl,
        merged.openingHours,
        merged.instagramUrl,
        merged.telegramUrl,
        merged.isPublished,
        publishedAt,
      ],
    )

    // نشانی قبلی برای ۳۰۱ نگه داشته می‌شود.
    await rememberSlug('business', id, current.slug, slug)

    const updated = await loadBusiness(id)
    await recordAudit({
      request,
      action: 'business.update',
      entityType: 'business',
      entityId: id,
      before: toAdminBusiness(current),
      after: updated,
    })
    return updated
  })

  // تغییر وضعیت انتشار بدون بازفرستادن کل فرم (از دکمه جدول).
  app.patch('/businesses/:id/publish', async (request) => {
    const id = parseId(request.params.id)
    const { isPublished } = parseBody(businessPublishSchema, request.body)

    const { rows } = await query(
      `UPDATE companies
          SET is_published = $2,
              published_at = CASE
                WHEN $2 AND published_at IS NULL THEN now()
                ELSE published_at
              END,
              submission_status = CASE WHEN $2 THEN 'approved' ELSE submission_status END,
              updated_at = now()
        WHERE id = $1
        RETURNING id`,
      [id, isPublished],
    )
    if (!rows[0]) throw new HttpError(404, 'این کسب‌وکار پیدا نشد', { code: 'not_found' })
    await recordAudit({
      request,
      action: isPublished ? 'business.publish' : 'business.unpublish',
      entityType: 'business',
      entityId: id,
      after: { isPublished },
    })

    return loadBusiness(id)
  })

  app.delete('/businesses/:id', async (request) => {
    const id = parseId(request.params.id)
    const before = await loadBusiness(id)
    const { rowCount } = await query('DELETE FROM companies WHERE id = $1', [id])
    if (!rowCount) throw new HttpError(404, 'این کسب‌وکار پیدا نشد', { code: 'not_found' })
    await recordAudit({ request, action: 'business.delete', entityType: 'business', entityId: id, before })

    return { ok: true }
  })
}
