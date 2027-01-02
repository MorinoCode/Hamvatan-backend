import { query } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { recordAudit } from '../../lib/audit.js'
import { rememberSlug } from '../../lib/slugHistory.js'
import { parseBody, parseQuery, pickString } from '../../lib/queryParams.js'
import { countTotal, listResponse, TOTAL_COLUMN } from '../../lib/paginatedList.js'
import { toAdminNews } from '../../lib/serialize.js'
import {
  NEWS_HAS_SWEDISH,
  parseId,
  safeEnqueuePush,
  slugifyTitle,
  uniqueSlug,
  unprocessable,
} from './shared.js'
import {
  assertNewsImageAlt,
  assertNewsPublishable,
  newsPatchSchema,
  newsQuerySchema,
  newsSchema,
} from './contentSchemas.js'

export { assertNewsImageAlt, assertNewsPublishable }

const NEWS_SELECT = `
  a.id, a.slug, a.title, a.summary, a.title_sv, a.excerpt_sv, a.body_sv, a.body, a.source_url,
  a.cover_image_url, a.image_alt,
  a.reading_time_minutes, a.status, a.published_at, a.created_at, a.updated_at,
  c.slug AS category_slug, c.name_fa AS category_name,
  s.slug AS source_slug, s.name AS source_name,
  a.external_id, a.source_name AS ingest_source_name, a.original_language, a.original_title,
  a.original_published_at, a.image_credit, a.review_note, a.reviewed_at,
  ic.name AS ingest_client_name
`

const NEWS_FROM_TABLES = `
  news_articles a
  JOIN news_categories c ON c.id = a.category_id
  LEFT JOIN news_sources s ON s.id = a.source_id
  LEFT JOIN news_ingest_clients ic ON ic.id = a.ingest_client_id
`

export async function loadNewsRow(id) {
  const { rows } = await query(`SELECT ${NEWS_SELECT} FROM ${NEWS_FROM_TABLES} WHERE a.id = $1`, [id])
  if (!rows[0]) throw new HttpError(404, 'این خبر پیدا نشد', { code: 'not_found' })
  return rows[0]
}

export async function loadNews(id) {
  return toAdminNews(await loadNewsRow(id))
}

async function newsCategoryId(slug) {
  const { rows } = await query('SELECT id FROM news_categories WHERE slug = $1 AND is_active', [slug])
  if (!rows[0]) throw unprocessable({ categorySlug: 'دسته انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

async function newsSourceId(slug) {
  if (!slug) return null
  const { rows } = await query('SELECT id FROM news_sources WHERE slug = $1', [slug])
  if (!rows[0]) throw unprocessable({ sourceSlug: 'منبع انتخاب‌شده وجود ندارد' })
  return rows[0].id
}

export function registerAdminNewsRoutes(app) {
  // گزینه‌های فرم: همان جدول‌های مرجع خبر.
  app.get('/news-options', async () => {
    const [{ rows: categories }, { rows: sources }] = await Promise.all([
      query('SELECT slug, name_fa FROM news_categories WHERE is_active ORDER BY sort_order, id'),
      query('SELECT slug, name FROM news_sources WHERE is_active ORDER BY name'),
    ])

    return {
      categories: categories.map((row) => ({ slug: row.slug, label: row.name_fa })),
      sources: sources.map((row) => ({ slug: row.slug, label: row.name })),
    }
  })

  app.get('/news', async (request) => {
    const filters = parseQuery(newsQuerySchema, {
      q: pickString(request.query.q),
      category: pickString(request.query.category),
      status: pickString(request.query.status),
      swedish: pickString(request.query.swedish),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const params = []
    const conditions = []

    if (filters.q) {
      params.push(`%${filters.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(a.title ILIKE $${params.length} ESCAPE '\\' OR COALESCE(a.title_sv, '') ILIKE $${params.length} ESCAPE '\\' OR a.summary ILIKE $${params.length} ESCAPE '\\' OR a.slug ILIKE $${params.length} ESCAPE '\\')`,
      )
    }
    if (filters.swedish === 'yes') conditions.push(NEWS_HAS_SWEDISH)
    if (filters.swedish === 'no') conditions.push(`NOT ${NEWS_HAS_SWEDISH}`)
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
      `SELECT ${NEWS_SELECT}, ${TOTAL_COLUMN} FROM ${NEWS_FROM_TABLES} ${where}
        ORDER BY a.published_at DESC NULLS LAST, a.id DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return listResponse(rows, {
      limit: filters.limit,
      offset: filters.offset,
      map: toAdminNews,
      count: countTotal({ from: NEWS_FROM_TABLES, where, params }),
    })
  })

  app.post('/news', async (request, reply) => {
    const data = parseBody(newsSchema, request.body)
    assertNewsPublishable(data)
    assertNewsImageAlt(data)
    if (!data.coverImageUrl) data.imageAlt = null

    const categoryId = await newsCategoryId(data.categorySlug)
    const sourceId = await newsSourceId(data.sourceSlug)

    let slug
    if (data.slug) {
      const { rows } = await query('SELECT 1 FROM news_articles WHERE slug = $1 LIMIT 1', [data.slug])
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای خبر دیگری ثبت شده است' })
      slug = data.slug
    } else {
      slug = await uniqueSlug('news_articles', slugifyTitle(data.title, 'news'))
    }

    const publishedAt =
      data.status === 'published' ? (data.publishedAt ?? new Date().toISOString()) : data.publishedAt

    const { rows } = await query(
      `INSERT INTO news_articles
         (slug, category_id, source_id, source_url, title, summary, body,
          reading_time_minutes, status, published_at, title_sv, excerpt_sv, body_sv,
          cover_image_url, image_alt)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING id`,
      [
        slug,
        categoryId,
        sourceId,
        data.sourceUrl,
        data.title,
        data.summary,
        data.body,
        data.readingTime,
        data.status,
        publishedAt,
        data.titleSv,
        data.excerptSv,
        data.bodySv ?? null,
        data.coverImageUrl,
        data.imageAlt ?? null,
      ],
    )

    const newsId = rows[0].id
    await recordAudit({
      request,
      action: 'news.create',
      entityType: 'news',
      entityId: newsId,
      after: { slug, title: data.title, status: data.status },
    })

    if (data.status === 'published' && data.sendPush) {
      await safeEnqueuePush(request, {
        entityType: 'news',
        entityId: newsId,
        triggerKind: 'publish',
        channel: 'news',
        categorySlug: data.categorySlug,
        pushScope: data.pushScope ?? 'category',
        title: data.title,
        body: data.summary || data.title,
        targetUrl: `/news/${slug}`,
        imageUrl: data.coverImageUrl,
        createdByAdminId: request.authUser?.id ?? null,
      })
    }

    return reply.code(201).send(await loadNews(newsId))
  })

  app.patch('/news/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadNewsRow(id)
    const raw = request.body ?? {}
    const has = (key) => Object.prototype.hasOwnProperty.call(raw, key)
    const patch = parseBody(newsPatchSchema, raw)

    const merged = {
      title: has('title') ? patch.title : current.title,
      slug: has('slug') ? patch.slug : current.slug,
      categorySlug: has('categorySlug') ? patch.categorySlug : current.category_slug,
      sourceSlug: has('sourceSlug') ? patch.sourceSlug : current.source_slug,
      sourceUrl: has('sourceUrl') ? patch.sourceUrl : current.source_url,
      summary: has('summary') ? patch.summary : current.summary,
      titleSv: has('titleSv') ? patch.titleSv : current.title_sv,
      excerptSv: has('excerptSv') ? patch.excerptSv : current.excerpt_sv,
      bodySv: has('bodySv') ? patch.bodySv : current.body_sv,
      coverImageUrl: has('coverImageUrl')
        ? patch.coverImageUrl
        : (current.cover_image_url ?? null),
      imageAlt: has('imageAlt') ? patch.imageAlt : (current.image_alt ?? null),
      body: has('body') ? patch.body : current.body,
      readingTime: has('readingTime') ? patch.readingTime : current.reading_time_minutes,
      status: has('status') ? patch.status : current.status,
      publishedAt: has('publishedAt')
        ? patch.publishedAt
        : current.published_at
          ? new Date(current.published_at).toISOString()
          : null,
    }

    if (!merged.coverImageUrl) merged.imageAlt = null
    assertNewsPublishable(merged)
    assertNewsImageAlt(merged)

    const categoryId = await newsCategoryId(merged.categorySlug)
    const sourceId = await newsSourceId(merged.sourceSlug)

    let slug = merged.slug
    if (!slug) {
      slug = await uniqueSlug('news_articles', slugifyTitle(merged.title, 'news'), id)
    } else if (slug !== current.slug) {
      const { rows } = await query('SELECT 1 FROM news_articles WHERE slug = $1 AND id <> $2::bigint LIMIT 1', [
        slug,
        id,
      ])
      if (rows.length) throw unprocessable({ slug: 'این نشانی قبلاً برای خبر دیگری ثبت شده است' })
    }

    const publishedAt =
      merged.status === 'published' ? (merged.publishedAt ?? new Date().toISOString()) : merged.publishedAt

    await query(
      `UPDATE news_articles
          SET slug = $2,
              category_id = $3,
              source_id = $4,
              source_url = $5,
              title = $6,
              summary = $7,
              body = $8,
              reading_time_minutes = $9,
              status = $10,
              published_at = $11,
              title_sv = $12,
              excerpt_sv = $13,
              body_sv = $14,
              cover_image_url = $15,
              image_alt = $16
        WHERE id = $1`,
      [
        id,
        slug,
        categoryId,
        sourceId,
        merged.sourceUrl,
        merged.title,
        merged.summary,
        merged.body,
        merged.readingTime,
        merged.status,
        publishedAt,
        merged.titleSv,
        merged.excerptSv,
        merged.bodySv ?? null,
        merged.coverImageUrl,
        merged.imageAlt ?? null,
      ],
    )

    // نشانی قبلی خبر برای ۳۰۱ ثبت می‌شود.
    await rememberSlug('news', id, current.slug, slug)

    await recordAudit({
      request,
      action: 'news.update',
      entityType: 'news',
      entityId: id,
      before: { slug: current.slug, title: current.title, status: current.status },
      after: { slug, title: merged.title, status: merged.status },
    })

    if (merged.status === 'published' && patch.sendPush) {
      await safeEnqueuePush(request, {
        entityType: 'news',
        entityId: id,
        triggerKind: 'publish',
        channel: 'news',
        categorySlug: merged.categorySlug,
        pushScope: patch.pushScope ?? 'category',
        title: merged.title,
        body: merged.summary || merged.title,
        targetUrl: `/news/${slug}`,
        imageUrl: merged.coverImageUrl,
        createdByAdminId: request.authUser?.id ?? null,
      })
    }

    return loadNews(id)
  })

  app.delete('/news/:id', async (request) => {
    const id = parseId(request.params.id)
    const current = await loadNewsRow(id)

    await query('DELETE FROM news_articles WHERE id = $1', [id])

    await recordAudit({
      request,
      action: 'news.delete',
      entityType: 'news',
      entityId: id,
      before: { slug: current.slug, title: current.title, status: current.status },
    })

    return { ok: true }
  })
}
