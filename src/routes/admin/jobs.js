import { query } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { recordAudit } from '../../lib/audit.js'
import { parseBody, parseQuery, pickString } from '../../lib/queryParams.js'
import { countTotal, listResponse, TOTAL_COLUMN } from '../../lib/paginatedList.js'
import { toAdminJob } from '../../lib/serialize.js'
import { parseId, safeEnqueuePush, slugifyTitle, uniqueSlug, unprocessable } from './shared.js'
import {
  DB_TO_JOB_TYPE,
  JOB_TYPE_TO_DB,
  assertJobPublishable,
  jobPatchSchema,
  jobQuerySchema,
  jobSchema,
} from './contentSchemas.js'

const JOB_SELECT = `
  j.id, j.slug, j.title, j.description, j.employment_type, j.is_remote,
  j.salary_min, j.salary_max, j.salary_currency, j.salary_period,
  j.company_name, j.contact_email, j.contact_phone, j.apply_url, j.status,
  j.published_at, j.expires_at, j.created_at, j.updated_at,
  c.slug AS category_slug, c.name_fa AS category_name,
  l.slug AS city_slug, l.name_fa AS city_name
`

const JOB_FROM_TABLES = `
  job_ads j
  JOIN job_categories c ON c.id = j.category_id
  LEFT JOIN locations l ON l.id = j.location_id
`

async function loadJobRow(id) {
  const { rows } = await query(`SELECT ${JOB_SELECT} FROM ${JOB_FROM_TABLES} WHERE j.id = $1`, [id])
  if (!rows[0]) throw new HttpError(404, 'این آگهی کاری پیدا نشد', { code: 'not_found' })
  return rows[0]
}

async function loadJob(id) {
  return toAdminJob(await loadJobRow(id))
}

async function jobCategoryId(slug) {
  const { rows } = await query('SELECT id FROM job_categories WHERE slug = $1 AND is_active', [slug])
  if (!rows[0]) throw unprocessable({ categorySlug: 'دسته انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

async function jobCityId(slug) {
  if (!slug) return null
  const { rows } = await query('SELECT id FROM locations WHERE slug = $1 AND is_active', [slug])
  if (!rows[0]) throw unprocessable({ citySlug: 'شهر انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

export function registerAdminJobRoutes(app) {
  // گزینه‌های فرم: همان جدول‌های مرجع شغل.
  app.get('/jobs-options', async () => {
    const [{ rows: categories }, { rows: cities }] = await Promise.all([
      query('SELECT slug, name_fa FROM job_categories WHERE is_active ORDER BY sort_order, id'),
      query('SELECT slug, name_fa FROM locations WHERE is_active ORDER BY sort_order, id'),
    ])

    return {
      categories: categories.map((row) => ({ slug: row.slug, label: row.name_fa })),
      cities: cities.map((row) => ({ slug: row.slug, label: row.name_fa })),
    }
  })

  app.get('/jobs', async (request) => {
    const filters = parseQuery(jobQuerySchema, {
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
        `(j.title ILIKE $${params.length} ESCAPE '\\' OR j.description ILIKE $${params.length} ESCAPE '\\' OR j.company_name ILIKE $${params.length} ESCAPE '\\' OR j.slug ILIKE $${params.length} ESCAPE '\\')`,
      )
    }
    if (filters.category) {
      params.push(filters.category)
      conditions.push(`c.slug = $${params.length}`)
    }
    if (filters.status) {
      params.push(filters.status)
      conditions.push(`j.status = $${params.length}`)
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const listParams = [...params, filters.limit, filters.offset]
    const { rows } = await query(
      `SELECT ${JOB_SELECT}, ${TOTAL_COLUMN} FROM ${JOB_FROM_TABLES} ${where}
        ORDER BY j.published_at DESC NULLS LAST, j.id DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return listResponse(rows, {
      limit: filters.limit,
      offset: filters.offset,
      map: toAdminJob,
      count: countTotal({ from: JOB_FROM_TABLES, where, params }),
    })
  })

  app.post('/jobs', async (request, reply) => {
    const data = parseBody(jobSchema, request.body)
    assertJobPublishable(data)

    const categoryId = await jobCategoryId(data.categorySlug)
    const locationId = await jobCityId(data.citySlug)

    let slug
    if (data.slug) {
      const { rows } = await query('SELECT 1 FROM job_ads WHERE slug = $1 LIMIT 1', [data.slug])
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای آگهی دیگری ثبت شده است' })
      slug = data.slug
    } else {
      slug = await uniqueSlug('job_ads', slugifyTitle(data.title, 'job'))
    }

    // وضعیت فعال بدون تاریخ در ویو عمومی دیده نمی‌شود؛ تاریخ همین لحظه.
    const publishedAt =
      data.status === 'active' ? (data.publishedAt ?? new Date().toISOString()) : data.publishedAt

    const { rows } = await query(
      `INSERT INTO job_ads
         (slug, category_id, location_id, title, description, employment_type,
          is_remote, salary_min, salary_max, salary_currency, salary_period,
          company_name, contact_email, contact_phone, apply_url, status, published_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       RETURNING id`,
      [
        slug,
        categoryId,
        locationId,
        data.title,
        data.description,
        JOB_TYPE_TO_DB[data.employmentType],
        data.isRemote,
        data.salaryMin,
        data.salaryMax,
        data.salaryCurrency,
        data.salaryPeriod,
        data.companyName,
        data.contactEmail,
        data.contactPhone ?? null,
        data.applyUrl,
        data.status,
        publishedAt,
        data.expiresAt,
      ],
    )

    const jobId = rows[0].id
    await recordAudit({
      request,
      action: 'job.create',
      entityType: 'job',
      entityId: jobId,
      after: { slug, title: data.title, status: data.status },
    })

    if (data.status === 'active' && data.sendPush) {
      await safeEnqueuePush(request, {
        entityType: 'job',
        entityId: jobId,
        triggerKind: 'publish',
        channel: 'job',
        categorySlug: data.categorySlug,
        citySlug: data.citySlug,
        pushScope: 'category',
        title: `آگهی کاری تازه: ${data.title}`,
        body: data.description,
        targetUrl: `/jobs/${slug}`,
        createdByAdminId: request.authUser?.id ?? null,
      })
    }

    return reply.code(201).send(await loadJob(jobId))
  })

  app.patch('/jobs/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadJobRow(id)
    const raw = request.body ?? {}
    const has = (key) => Object.prototype.hasOwnProperty.call(raw, key)
    const patch = parseBody(jobPatchSchema, raw)

    const merged = {
      title: has('title') ? patch.title : current.title,
      slug: has('slug') ? patch.slug : current.slug,
      categorySlug: has('categorySlug') ? patch.categorySlug : current.category_slug,
      citySlug: has('citySlug') ? patch.citySlug : current.city_slug,
      employmentType: has('employmentType')
        ? patch.employmentType
        : DB_TO_JOB_TYPE[current.employment_type],
      companyName: has('companyName') ? patch.companyName : (current.company_name ?? ''),
      description: has('description') ? patch.description : current.description,
      isRemote: has('isRemote') ? patch.isRemote : current.is_remote,
      salaryMin: has('salaryMin')
        ? patch.salaryMin
        : current.salary_min === null
          ? null
          : Number(current.salary_min),
      salaryMax: has('salaryMax')
        ? patch.salaryMax
        : current.salary_max === null
          ? null
          : Number(current.salary_max),
      salaryPeriod: has('salaryPeriod') ? patch.salaryPeriod : current.salary_period,
      salaryCurrency: has('salaryCurrency') ? patch.salaryCurrency : current.salary_currency,
      contactEmail: has('contactEmail') ? patch.contactEmail : (current.contact_email ?? null),
      contactPhone: has('contactPhone') ? (patch.contactPhone ?? null) : (current.contact_phone ?? null),
      applyUrl: has('applyUrl') ? patch.applyUrl : (current.apply_url ?? null),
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

    assertJobPublishable(merged)

    const categoryId = await jobCategoryId(merged.categorySlug)
    const locationId = await jobCityId(merged.citySlug)

    let slug = merged.slug
    if (!slug) {
      slug = await uniqueSlug('job_ads', slugifyTitle(merged.title, 'job'), id)
    } else if (slug !== current.slug) {
      const { rows } = await query(
        'SELECT 1 FROM job_ads WHERE slug = $1 AND id <> $2::bigint LIMIT 1',
        [slug, id],
      )
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای آگهی دیگری ثبت شده است' })
    }

    const publishedAt =
      merged.status === 'active' ? (merged.publishedAt ?? new Date().toISOString()) : merged.publishedAt

    await query(
      `UPDATE job_ads
          SET slug = $2,
              category_id = $3,
              location_id = $4,
              title = $5,
              description = $6,
              employment_type = $7,
              is_remote = $8,
              salary_min = $9,
              salary_max = $10,
              salary_currency = $11,
              salary_period = $12,
              company_name = $13,
              contact_email = $14,
              contact_phone = $15,
              apply_url = $16,
              status = $17,
              published_at = $18,
              expires_at = $19
        WHERE id = $1`,
      [
        id,
        slug,
        categoryId,
        locationId,
        merged.title,
        merged.description,
        JOB_TYPE_TO_DB[merged.employmentType],
        merged.isRemote,
        merged.salaryMin,
        merged.salaryMax,
        merged.salaryCurrency,
        merged.salaryPeriod,
        merged.companyName,
        merged.contactEmail,
        merged.contactPhone,
        merged.applyUrl,
        merged.status,
        publishedAt,
        merged.expiresAt,
      ],
    )

    await recordAudit({
      request,
      action: 'job.update',
      entityType: 'job',
      entityId: id,
      before: { slug: current.slug, title: current.title, status: current.status },
      after: { slug, title: merged.title, status: merged.status },
    })

    if (merged.status === 'active' && patch.sendPush) {
      await safeEnqueuePush(request, {
        entityType: 'job',
        entityId: id,
        triggerKind: 'publish',
        channel: 'job',
        categorySlug: merged.categorySlug,
        citySlug: merged.citySlug,
        pushScope: 'category',
        title: `آگهی کاری تازه: ${merged.title}`,
        body: merged.description,
        targetUrl: `/jobs/${slug}`,
        createdByAdminId: request.authUser?.id ?? null,
      })
    }

    return loadJob(id)
  })

  app.delete('/jobs/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadJobRow(id)

    await query('DELETE FROM job_ads WHERE id = $1', [id])

    await recordAudit({
      request,
      action: 'job.delete',
      entityType: 'job',
      entityId: id,
      before: { slug: current.slug, title: current.title, status: current.status },
    })

    return { ok: true }
  })
}
