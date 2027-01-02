import { z } from 'zod'
import { query } from '../../db/pool.js'
import { loadContentReport, resolveContentReport } from '../../lib/contentReports.js'
import { parseBody, parseQuery, pickString } from '../../lib/queryParams.js'
import { countTotal, listResponse, TOTAL_COLUMN } from '../../lib/paginatedList.js'
import { sanitizePlainText } from '../../lib/sanitize.js'
import { toAdminContentReport } from '../../lib/serialize.js'
import { parseId } from './shared.js'

const contentReportQuerySchema = z.object({
  status: z.enum(['open', 'resolved', 'dismissed']).optional(),
  targetType: z.enum(['classified', 'job', 'news', 'business']).optional(),
  q: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

const contentReportResolveSchema = z.object({
  action: z.enum(['remove', 'dismiss']),
  note: z
    .union([z.string(), z.null()])
    .transform((value) => {
      const cleaned = value ? sanitizePlainText(value) : ''
      return cleaned ? cleaned : null
    })
    .refine((value) => value === null || value.length <= 500, 'حداکثر ۵۰۰ نویسه مجاز است')
    .default(null),
})

export function registerAdminModerationReportRoutes(app) {
  app.get('/content-reports', async (request) => {
    const filters = parseQuery(contentReportQuerySchema, {
      status: pickString(request.query.status),
      targetType: pickString(request.query.targetType),
      q: pickString(request.query.q),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const params = []
    const conditions = []

    if (filters.status) {
      params.push(filters.status)
      conditions.push(`r.status = $${params.length}`)
    }
    if (filters.targetType) {
      params.push(filters.targetType)
      conditions.push(`r.target_type = $${params.length}`)
    }
    if (filters.q) {
      params.push(`%${filters.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(r.target_title ILIKE $${params.length} ESCAPE '\\'
          OR r.details ILIKE $${params.length} ESCAPE '\\'
          OR r.reporter_email ILIKE $${params.length} ESCAPE '\\')`,
      )
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const listParams = [...params, filters.limit, filters.offset]

    const [{ rows }, { rows: summaryRows }] = await Promise.all([
      query(
        `SELECT r.*, u.display_name AS resolved_by_name, ${TOTAL_COLUMN}
           FROM content_reports r
           LEFT JOIN users u ON u.id = r.resolved_by
           ${where}
          ORDER BY CASE WHEN r.status = 'open' THEN 0 ELSE 1 END,
                   r.last_reported_at DESC,
                   r.id DESC
          LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams,
      ),
      query(
        `SELECT count(*) FILTER (WHERE status = 'open')::int AS open,
                count(*) FILTER (WHERE status = 'open' AND target_type = 'classified')::int AS open_classified,
                count(*) FILTER (WHERE status = 'open' AND target_type = 'job')::int AS open_job,
                count(*) FILTER (WHERE status = 'open' AND target_type = 'news')::int AS open_news,
                count(*) FILTER (WHERE status = 'open' AND target_type = 'business')::int AS open_business,
                count(*) FILTER (WHERE action_taken = 'removed')::int AS removed,
                floor(extract(epoch FROM now() - min(last_reported_at)
                              FILTER (WHERE status = 'open')))::int AS oldest_open_age_seconds
           FROM content_reports`,
      ),
    ])

    const summary = summaryRows[0]

    return {
      ...(await listResponse(rows, {
        limit: filters.limit,
        offset: filters.offset,
        map: toAdminContentReport,
        count: countTotal({ from: 'content_reports r', where, params }),
      })),
      summary: {
        open: Number(summary.open),
        openClassified: Number(summary.open_classified),
        openJob: Number(summary.open_job),
        openNews: Number(summary.open_news),
        openBusiness: Number(summary.open_business),
        removed: Number(summary.removed),
        oldestOpenAgeSeconds:
          summary.oldest_open_age_seconds === null
            ? null
            : Number(summary.oldest_open_age_seconds),
      },
    }
  })

  app.get('/content-reports/:id', async (request) => {
    return loadContentReport(parseId(request.params.id))
  })

  app.post('/content-reports/:id/resolve', async (request) => {
    const id = parseId(request.params.id)
    const body = parseBody(contentReportResolveSchema, request.body ?? {})
    return resolveContentReport({ id, action: body.action, note: body.note, request })
  })
}
