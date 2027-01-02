import { z } from 'zod'
import { config } from '../../config.js'
import { query } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { toAssignee } from '../../lib/assignment.js'
import { parseQuery, pickString } from '../../lib/queryParams.js'
import { countTotal, listResponse, TOTAL_COLUMN } from '../../lib/paginatedList.js'
import { decodeCursor, encodeCursor } from '../../lib/cursor.js'
import { toAdminAdRequest } from '../../lib/serialize.js'
import { ID_PATTERN, cursorPage, isoDate, parseId } from './shared.js'
import { AD_REQUEST_SELECT } from './adRequestActions.js'
import { registerAdminAdRequestMutationRoutes } from './adRequestMutations.js'

const adRequestQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  status: z.enum(['pending', 'needs_info', 'approved', 'rejected']).optional(),
  assigned: z.union([z.literal('me'), z.literal('unassigned'), z.string().regex(ID_PATTERN)]).optional(),
  overdue: z.literal('only').optional(),
  duplicates: z.enum(['only', 'exclude']).optional(),
  sort: z.enum(['oldest', 'newest']).default('oldest'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  mode: z.enum(['offset', 'cursor']).default('offset'),
  cursor: z.string().trim().max(200).optional(),
})

const conflictsQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
  startsAt: isoDate.optional(),
})

async function queueSummary() {
  const { rows: summaryRows } = await query(
    `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
            count(*) FILTER (WHERE status = 'needs_info')::int AS needs_info,
            count(*) FILTER (WHERE duplicate_of IS NOT NULL
                               AND status IN ('pending', 'needs_info'))::int AS duplicates,
            count(*) FILTER (WHERE status IN ('pending', 'needs_info')
                               AND created_at < now() - interval '48 hours')::int AS overdue,
            floor(extract(epoch FROM now() - min(created_at)
                          FILTER (WHERE status IN ('pending', 'needs_info'))))::int AS oldest_open_age_seconds
       FROM ad_requests`,
  )
  const summary = summaryRows[0]
  return {
    pending: Number(summary.pending),
    needsInfo: Number(summary.needs_info),
    duplicates: Number(summary.duplicates),
    overdue: Number(summary.overdue),
    oldestOpenAgeSeconds:
      summary.oldest_open_age_seconds === null ? null : Number(summary.oldest_open_age_seconds),
  }
}

export function registerAdminAdRequestRoutes(app) {
  app.get('/ad-requests/capacity', async () => {
    const { rows } = await query(
      `SELECT p.code, p.label_fa AS label, p.max_items::int AS "maxItems",
              (SELECT count(*)::int FROM ad_requests r
                WHERE r.status = 'pending' AND r.placement_code = p.code) AS pending,
              (SELECT count(*)::int
                 FROM ad_creative_placements cpl
                 JOIN ad_creatives cr ON cr.id = cpl.creative_id
                 JOIN ad_campaigns cp ON cp.id = cr.campaign_id
                WHERE cpl.placement_id = p.id
                  AND cr.is_active
                  AND cr.deleted_at IS NULL
                  AND cp.status = 'active'
                  AND cp.starts_at <= now()
                  AND cp.ends_at > now()) AS live
         FROM ad_placements p
        WHERE p.is_active
        ORDER BY p.id`,
    )
    return {
      items: rows.map((row) => ({
        code: row.code,
        label: row.label,
        maxItems: Number(row.maxItems),
        pending: Number(row.pending),
        live: Number(row.live),
        full: Number(row.live) >= Number(row.maxItems),
      })),
    }
  })

  app.get('/ad-requests', async (request) => {
    const filters = parseQuery(adRequestQuerySchema, {
      q: pickString(request.query.q),
      status: pickString(request.query.status),
      assigned: pickString(request.query.assigned),
      duplicates: pickString(request.query.duplicates),
      overdue: pickString(request.query.overdue),
      sort: pickString(request.query.sort),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
      mode: pickString(request.query.mode) ?? 'offset',
      cursor: pickString(request.query.cursor),
    })

    const params = []
    const conditions = []

    if (filters.q) {
      params.push(`%${filters.q.replace(/[\\%_]/g, '\\$&')}%`)
      conditions.push(
        `(r.advertiser_name ILIKE $${params.length} ESCAPE '\\'
          OR r.title ILIKE $${params.length} ESCAPE '\\'
          OR r.contact_email ILIKE $${params.length} ESCAPE '\\'
          OR r.contact_phone ILIKE $${params.length} ESCAPE '\\'
          OR r.message ILIKE $${params.length} ESCAPE '\\'
          OR r.target_url ILIKE $${params.length} ESCAPE '\\')`,
      )
    }
    if (filters.status) {
      params.push(filters.status)
      conditions.push(`r.status = $${params.length}::ad_request_status`)
    }
    const assignedTo = filters.assigned === 'me' ? request.authUser?.id : filters.assigned
    if (assignedTo === 'unassigned') {
      conditions.push('r.assigned_to IS NULL')
    } else if (assignedTo) {
      params.push(assignedTo)
      conditions.push(`r.assigned_to = $${params.length}`)
    }
    if (filters.duplicates === 'only') {
      conditions.push('r.duplicate_of IS NOT NULL')
    } else if (filters.duplicates === 'exclude') {
      conditions.push('r.duplicate_of IS NULL')
    }
    if (filters.overdue === 'only') {
      conditions.push(
        "r.status IN ('pending', 'needs_info') AND r.created_at < now() - interval '48 hours'",
      )
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const bucket = `(r.status IN ('pending', 'needs_info'))::int`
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
                   AND (date_trunc('milliseconds', r.created_at), r.id) ${filters.sort === 'newest' ? '<' : '>'} ($${c}::timestamptz, $${d}::bigint)))`
      }
      cursorParams.push(filters.limit + 1)
      const l = cursorParams.length
      const cursorWhere = keyset ? (where ? `${where} AND ${keyset}` : `WHERE ${keyset}`) : where
      const { rows } = await query(
        `SELECT ${AD_REQUEST_SELECT}
           FROM ad_requests r
           LEFT JOIN ad_placements p ON p.code = r.placement_code
           LEFT JOIN users u ON u.id = r.assigned_to
          ${cursorWhere}
          ORDER BY ${bucket} DESC, date_trunc('milliseconds', r.created_at) ${direction}, r.id ${direction}
          LIMIT $${l}`,
        cursorParams,
      )
      return {
        ...cursorPage(rows, {
          limit: filters.limit,
          map: toAdminAdRequest,
          cursorOf: (row) =>
            encodeCursor([
              ['pending', 'needs_info'].includes(row.status) ? 1 : 0,
              new Date(row.created_at).toISOString(),
              String(row.id),
            ]),
        }),
        summary: await queueSummary(),
      }
    }

    const listParams = [...params, filters.limit, filters.offset]
    const { rows } = await query(
      `SELECT ${AD_REQUEST_SELECT}, ${TOTAL_COLUMN}
         FROM ad_requests r
         LEFT JOIN ad_placements p ON p.code = r.placement_code
         LEFT JOIN users u ON u.id = r.assigned_to
        ${where}
        ORDER BY ${bucket} DESC, r.created_at ${direction}, r.id ${direction}
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return {
      ...(await listResponse(rows, {
        limit: filters.limit,
        offset: filters.offset,
        map: toAdminAdRequest,
        count: countTotal({ from: 'ad_requests r', where, params }),
      })),
      summary: await queueSummary(),
    }
  })

  app.get('/ad-requests/assignees', async () => {
    const capacity = config.team.assignmentCapacity
    const { rows } = await query(
      `SELECT u.id, u.email, u.display_name, u.role,
              (SELECT count(*)::int
                 FROM ad_requests r
                WHERE r.assigned_to = u.id
                  AND r.status IN ('pending', 'needs_info')) AS open_assigned
         FROM users u
        WHERE u.status = 'active' AND u.role IN ('admin', 'moderator')
        ORDER BY open_assigned ASC, u.id ASC`,
    )
    return { capacity, items: rows.map((row) => toAssignee(row, capacity)) }
  })

  app.get('/ad-requests/:id/conflicts', async (request) => {
    const id = parseId(request.params.id)
    const { days, startsAt: parsedStart } = parseQuery(conflictsQuerySchema, {
      days: pickString(request.query.days) ?? 30,
      startsAt: pickString(request.query.startsAt),
    })
    const startsAt = parsedStart ?? new Date()

    const { rows } = await query(
      `SELECT r.id, r.placement_code, r.type, p.id AS placement_id,
              p.label_fa, p.max_items, p.base_price
         FROM ad_requests r
         LEFT JOIN ad_placements p ON p.code = r.placement_code
        WHERE r.id = $1`,
      [id],
    )
    const item = rows[0]
    if (!item) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
    if (!item.placement_id) return { placement: null, full: false, conflicts: [], days }

    const endsAt = new Date(startsAt.getTime() + days * 86_400_000)
    const { rows: conflicts } = await query(
      `SELECT cr.id, cr.title, cp.name AS campaign_name, cp.ends_at
         FROM ad_creative_placements cpl
         JOIN ad_creatives cr ON cr.id = cpl.creative_id
         JOIN ad_campaigns cp ON cp.id = cr.campaign_id
        WHERE cpl.placement_id = $1
          AND cr.is_active AND cr.deleted_at IS NULL
          AND cp.status = 'active'
          AND cp.starts_at < $3::timestamptz
          AND cp.ends_at > $2::timestamptz
        ORDER BY cp.ends_at, cr.id`,
      [item.placement_id, startsAt.toISOString(), endsAt.toISOString()],
    )

    return {
      placement: { code: item.placement_code, label: item.label_fa },
      maxItems: Number(item.max_items),
      booked: conflicts.length,
      full: conflicts.length >= Number(item.max_items),
      basePrice: item.base_price === null ? null : Number(item.base_price),
      days,
      conflicts: conflicts.map((row) => ({
        id: String(row.id),
        title: row.title ?? '',
        campaignName: row.campaign_name,
        endsAt: row.ends_at,
      })),
    }
  })

  registerAdminAdRequestMutationRoutes(app)
}
