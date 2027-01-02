import { z } from 'zod'
import { query } from '../../db/pool.js'
import { parseBody, parseQuery, pickString } from '../../lib/queryParams.js'
import { countTotal, listResponse, TOTAL_COLUMN } from '../../lib/paginatedList.js'
import { decodeCursor, encodeCursor } from '../../lib/cursor.js'
import { toAdminListing } from '../../lib/serialize.js'
import {
  cursorPage,
  optionalNullableText,
  parseId,
  unprocessable,
  versionField,
} from './shared.js'
import {
  LISTING_SELECT,
  approveListing,
  listingKind,
  listingQueueSummary,
  rejectListing,
} from './moderationListings.js'
import { registerAdminModerationReportRoutes } from './moderationReports.js'

const LISTING_STATUSES = ['draft', 'pending_review', 'active', 'paused', 'expired', 'rejected']

const listingQuerySchema = z.object({
  kind: z.enum(['classified', 'job']).optional(),
  status: z.enum(LISTING_STATUSES).optional(),
  q: z.string().trim().max(120).optional(),
  sort: z.enum(['oldest', 'newest']).default('oldest'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  mode: z.enum(['offset', 'cursor']).default('offset'),
  cursor: z.string().trim().max(200).optional(),
})

const listingApproveSchema = z.object({
  durationDays: z.coerce.number().int().min(1).max(90).default(30),
  version: versionField.optional(),
})

const listingRejectSchema = z.object({
  note: optionalNullableText(500),
  reason: z.enum(['incomplete', 'incompatible', 'prohibited', 'duplicate', 'other']).optional(),
  version: versionField.optional(),
})

export function registerAdminModerationRoutes(app) {
  app.get('/listings', async (request) => {
    const filters = parseQuery(listingQuerySchema, {
      kind: pickString(request.query.kind),
      status: pickString(request.query.status),
      q: pickString(request.query.q),
      sort: pickString(request.query.sort),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
      mode: pickString(request.query.mode) ?? 'offset',
      cursor: pickString(request.query.cursor),
    })

    const params = []
    const conditions = []

    if (filters.kind) {
      params.push(filters.kind)
      conditions.push(`t.kind = $${params.length}`)
    }
    if (filters.status) {
      params.push(filters.status)
      conditions.push(`t.status = $${params.length}::listing_status`)
    }
    if (filters.q) {
      params.push(`%${filters.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(t.title ILIKE $${params.length} ESCAPE '\\'
          OR t.contact_email ILIKE $${params.length} ESCAPE '\\'
          OR coalesce(t.company_name, '') ILIKE $${params.length} ESCAPE '\\')`,
      )
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const bucket = "(t.status = 'pending_review')::int"
    const direction = filters.sort === 'newest' ? 'DESC' : 'ASC'

    if (filters.mode === 'cursor' || filters.cursor) {
      const keys = filters.cursor ? decodeCursor(filters.cursor, { withBucket: true }) : null
      const cursorParams = [...params]
      let keyset = ''
      if (keys) {
        cursorParams.push(keys.bucket, keys.createdAt, keys.id)
        const b = cursorParams.length - 2
        const c = cursorParams.length - 1
        const d = cursorParams.length
        keyset = `(${bucket} < $${b}
               OR (${bucket} = $${b}
                   AND (date_trunc('milliseconds', t.created_at), t.id) ${filters.sort === 'newest' ? '<' : '>'} ($${c}::timestamptz, $${d}::bigint)))`
      }
      cursorParams.push(filters.limit + 1)
      const l = cursorParams.length
      const cursorWhere = keyset ? (where ? `${where} AND ${keyset}` : `WHERE ${keyset}`) : where
      const { rows } = await query(
        `SELECT t.* FROM (${LISTING_SELECT}) t
          ${cursorWhere}
          ORDER BY ${bucket} DESC, date_trunc('milliseconds', t.created_at) ${direction}, t.id ${direction}
          LIMIT $${l}`,
        cursorParams,
      )
      return {
        ...cursorPage(rows, {
          limit: filters.limit,
          map: toAdminListing,
          cursorOf: (row) =>
            encodeCursor([
              row.status === 'pending_review' ? 1 : 0,
              new Date(row.created_at).toISOString(),
              String(row.id),
            ]),
        }),
        summary: await listingQueueSummary(),
      }
    }

    const listParams = [...params, filters.limit, filters.offset]
    const { rows } = await query(
      `SELECT t.*, ${TOTAL_COLUMN} FROM (${LISTING_SELECT}) t
        ${where}
        ORDER BY ${bucket} DESC,
                 t.created_at ${direction},
                 t.id ${direction}
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return {
      ...(await listResponse(rows, {
        limit: filters.limit,
        offset: filters.offset,
        map: toAdminListing,
        count: countTotal({ from: `(${LISTING_SELECT}) t`, where, params }),
      })),
      summary: await listingQueueSummary(),
    }
  })

  app.post('/listings/:kind/:id/approve', async (request) => {
    const kind = listingKind(request.params.kind)
    const id = parseId(request.params.id)
    const body = parseBody(listingApproveSchema, request.body ?? {})
    return approveListing({
      kind,
      id,
      durationDays: body.durationDays,
      version: body.version,
      request,
    })
  })

  app.post('/listings/:kind/:id/reject', async (request) => {
    const kind = listingKind(request.params.kind)
    const id = parseId(request.params.id)
    const body = parseBody(listingRejectSchema, request.body ?? {})
    if (!body.note) throw unprocessable({ note: 'دلیل رد را برای آگهی‌دهنده بنویسید' })
    return rejectListing({
      kind,
      id,
      note: body.note,
      reason: body.reason,
      version: body.version,
      request,
    })
  })

  registerAdminModerationReportRoutes(app)
}
