import { query } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { recordAudit } from '../../lib/audit.js'
import { parseBody, parseQuery, pickString } from '../../lib/queryParams.js'
import { countTotal, listResponse, TOTAL_COLUMN } from '../../lib/paginatedList.js'
import { toAdminClassified } from '../../lib/serialize.js'
import { parseId, safeEnqueuePush, slugifyTitle, uniqueSlug, unprocessable } from './shared.js'
import {
  assertClassifiedPublishable,
  classifiedPatchSchema,
  classifiedQuerySchema,
  classifiedSchema,
} from './contentSchemas.js'

const CLASSIFIED_SELECT = `
  a.id, a.slug, a.title, a.description,
  a.price_amount, a.price_type, a.currency,
  a.contact_name, a.contact_email, a.contact_phone,
  a.status, a.published_at, a.expires_at, a.created_at, a.updated_at,
  c.slug AS category_slug, c.name_fa AS category_name,
  l.slug AS city_slug, l.name_fa AS city_name
`

const CLASSIFIED_FROM_TABLES = `
  classified_ads a
  JOIN classified_categories c ON c.id = a.category_id
  LEFT JOIN locations l ON l.id = a.location_id
`

async function loadClassifiedRow(id) {
  const { rows } = await query(
    `SELECT ${CLASSIFIED_SELECT} FROM ${CLASSIFIED_FROM_TABLES} WHERE a.id = $1`,
    [id],
  )
  if (!rows[0]) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
  return rows[0]
}

async function loadClassified(id) {
  return toAdminClassified(await loadClassifiedRow(id))
}

async function classifiedCategoryId(slug) {
  const { rows } = await query(
    'SELECT id FROM classified_categories WHERE slug = $1 AND is_active',
    [slug],
  )
  if (!rows[0]) throw unprocessable({ categorySlug: 'دسته انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

async function classifiedCityId(slug) {
  if (!slug) return null
  const { rows } = await query('SELECT id FROM locations WHERE slug = $1 AND is_active', [slug])
  if (!rows[0]) throw unprocessable({ citySlug: 'شهر انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

export function registerAdminClassifiedRoutes(app) {
  // گزینه‌های فرم: همان جدول‌های مرجع آگهی متفرقه.
  app.get('/classifieds-options', async () => {
    const [{ rows: categories }, { rows: cities }] = await Promise.all([
      query(
        'SELECT slug, name_fa FROM classified_categories WHERE is_active ORDER BY sort_order, id',
      ),
      query('SELECT slug, name_fa FROM locations WHERE is_active ORDER BY sort_order, id'),
    ])

    return {
      categories: categories.map((row) => ({ slug: row.slug, label: row.name_fa })),
      cities: cities.map((row) => ({ slug: row.slug, label: row.name_fa })),
    }
  })

  app.get('/classifieds', async (request) => {
    const filters = parseQuery(classifiedQuerySchema, {
      q: pickString(request.query.q),
      category: pickString(request.query.category),
      status: pickString(request.query.status),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const params = []
    const conditions = []

    if (filters.q) {
      params.push(`%${filters.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(a.title ILIKE $${params.length} ESCAPE '\\' OR a.description ILIKE $${params.length} ESCAPE '\\' OR a.contact_name ILIKE $${params.length} ESCAPE '\\' OR a.slug ILIKE $${params.length} ESCAPE '\\')`,
      )
    }
    if (filters.category) {
      params.push(filters.category)
      conditions.push(`c.slug = $${params.length}`)
    }
    if (filters.status) {
      params.push(filters.status)
      conditions.push(`a.status = $${params.length}`)
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const listParams = [...params, filters.limit, filters.offset]
    const { rows } = await query(
      `SELECT ${CLASSIFIED_SELECT}, ${TOTAL_COLUMN} FROM ${CLASSIFIED_FROM_TABLES} ${where}
        ORDER BY a.published_at DESC NULLS LAST, a.id DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return listResponse(rows, {
      limit: filters.limit,
      offset: filters.offset,
      map: toAdminClassified,
      count: countTotal({ from: CLASSIFIED_FROM_TABLES, where, params }),
    })
  })

  app.post('/classifieds', async (request, reply) => {
    const data = parseBody(classifiedSchema, request.body)
    assertClassifiedPublishable(data)

    const categoryId = await classifiedCategoryId(data.categorySlug)
    const locationId = await classifiedCityId(data.citySlug)

    let slug
    if (data.slug) {
      const { rows } = await query('SELECT 1 FROM classified_ads WHERE slug = $1 LIMIT 1', [data.slug])
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای آگهی دیگری ثبت شده است' })
      slug = data.slug
    } else {
      slug = await uniqueSlug('classified_ads', slugifyTitle(data.title, 'ad'))
    }

    const publishedAt =
      data.status === 'active' ? (data.publishedAt ?? new Date().toISOString()) : data.publishedAt

    const { rows } = await query(
      `INSERT INTO classified_ads
         (slug, category_id, location_id, title, description,
          price_amount, price_type, currency,
          contact_name, contact_email, contact_phone,
          status, published_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING id`,
      [
        slug,
        categoryId,
        locationId,
        data.title,
        data.description,
        data.priceAmount,
        data.priceType,
        data.currency,
        data.contactName,
        data.contactEmail,
        data.contactPhone,
        data.status,
        publishedAt,
        data.expiresAt,
      ],
    )

    const classifiedId = rows[0].id
    await recordAudit({
      request,
      action: 'classified.create',
      entityType: 'classified',
      entityId: classifiedId,
      after: { slug, title: data.title, status: data.status },
    })

    if (data.status === 'active' && data.sendPush) {
      await safeEnqueuePush(request, {
        entityType: 'classified',
        entityId: classifiedId,
        triggerKind: 'publish',
        channel: 'classified',
        categorySlug: data.categorySlug,
        citySlug: data.citySlug,
        pushScope: 'category',
        title: `آگهی متفرقه تازه: ${data.title}`,
        body: data.description,
        targetUrl: `/classifieds/${slug}`,
        createdByAdminId: request.authUser?.id ?? null,
      })
    }

    return reply.code(201).send(await loadClassified(classifiedId))
  })

  app.patch('/classifieds/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadClassifiedRow(id)
    const raw = request.body ?? {}
    const has = (key) => Object.prototype.hasOwnProperty.call(raw, key)
    const patch = parseBody(classifiedPatchSchema, raw)

    const merged = {
      title: has('title') ? patch.title : current.title,
      slug: has('slug') ? patch.slug : current.slug,
      categorySlug: has('categorySlug') ? patch.categorySlug : current.category_slug,
      citySlug: has('citySlug') ? patch.citySlug : current.city_slug,
      description: has('description') ? patch.description : current.description,
      priceType: has('priceType') ? patch.priceType : current.price_type,
      priceAmount: has('priceAmount')
        ? patch.priceAmount
        : current.price_amount === null
          ? null
          : Number(current.price_amount),
      currency: has('currency') ? patch.currency : current.currency,
      contactName: has('contactName') ? patch.contactName : (current.contact_name ?? null),
      contactEmail: has('contactEmail') ? patch.contactEmail : (current.contact_email ?? null),
      contactPhone: has('contactPhone') ? patch.contactPhone : (current.contact_phone ?? null),
      status: has('status') ? patch.status : current.status,
      publishedAt: has('publishedAt')
        ? patch.publishedAt
        : current.published_at
          ? new Date(current.published_at).toISOString()
          : null,
      expiresAt: has('expiresAt')
        ? patch.expiresAt
        : current.expires_at
          ? new Date(current.expires_at).toISOString()
          : null,
    }

    assertClassifiedPublishable(merged)

    const categoryId = await classifiedCategoryId(merged.categorySlug)
    const locationId = await classifiedCityId(merged.citySlug)

    let slug = merged.slug
    if (!slug) {
      slug = await uniqueSlug('classified_ads', slugifyTitle(merged.title, 'ad'), id)
    } else if (slug !== current.slug) {
      const { rows } = await query(
        'SELECT 1 FROM classified_ads WHERE slug = $1 AND id <> $2::bigint LIMIT 1',
        [slug, id],
      )
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای آگهی دیگری ثبت شده است' })
    }

    const publishedAt =
      merged.status === 'active' ? (merged.publishedAt ?? new Date().toISOString()) : merged.publishedAt

    await query(
      `UPDATE classified_ads
          SET slug = $2,
              category_id = $3,
              location_id = $4,
              title = $5,
              description = $6,
              price_amount = $7,
              price_type = $8,
              currency = $9,
              contact_name = $10,
              contact_email = $11,
              contact_phone = $12,
              status = $13,
              published_at = $14,
              expires_at = $15
        WHERE id = $1`,
      [
        id,
        slug,
        categoryId,
        locationId,
        merged.title,
        merged.description,
        merged.priceAmount,
        merged.priceType,
        merged.currency,
        merged.contactName,
        merged.contactEmail,
        merged.contactPhone,
        merged.status,
        publishedAt,
        merged.expiresAt,
      ],
    )

    await recordAudit({
      request,
      action: 'classified.update',
      entityType: 'classified',
      entityId: id,
      before: { slug: current.slug, title: current.title, status: current.status },
      after: { slug, title: merged.title, status: merged.status },
    })

    if (merged.status === 'active' && patch.sendPush) {
      await safeEnqueuePush(request, {
        entityType: 'classified',
        entityId: id,
        triggerKind: 'publish',
        channel: 'classified',
        categorySlug: merged.categorySlug,
        citySlug: merged.citySlug,
        pushScope: 'category',
        title: `آگهی متفرقه تازه: ${merged.title}`,
        body: merged.description,
        targetUrl: `/classifieds/${slug}`,
        createdByAdminId: request.authUser?.id ?? null,
      })
    }

    return loadClassified(id)
  })

  app.delete('/classifieds/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadClassifiedRow(id)

    await query('DELETE FROM classified_ads WHERE id = $1', [id])

    await recordAudit({
      request,
      action: 'classified.delete',
      entityType: 'classified',
      entityId: id,
      before: { slug: current.slug, title: current.title, status: current.status },
    })

    return { ok: true }
  })
}
