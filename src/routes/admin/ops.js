import { z } from 'zod'
import { config } from '../../config.js'
import { query } from '../../db/pool.js'
import {
  listOutboxNotifications,
  outboxSummary,
  retryOutboxNotification,
  OUTBOX_STATUSES,
} from '../../lib/outboxAdmin.js'
import { listSearchGaps, SEARCH_SCOPES } from '../../lib/searchStats.js'
import { parseQuery, pickString } from '../../lib/queryParams.js'
import { countTotal, listResponse, TOTAL_COLUMN } from '../../lib/paginatedList.js'
import { decodeCursor, encodeCursor } from '../../lib/cursor.js'
import { ID_PATTERN, cursorPage, parseId } from './shared.js'
import { registerAdminReportRoutes } from './reports.js'
import { registerAdminPushAndConfigRoutes } from './pushAndConfig.js'
import { registerAdminTeamRoutes } from './team.js'

const outboxQuerySchema = z.object({
  status: z.enum(OUTBOX_STATUSES).optional(),
  template: z.string().trim().max(60).optional(),
  q: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

const searchGapsQuerySchema = z.object({
  scope: z.enum(SEARCH_SCOPES).optional(),
  days: z.coerce.number().int().min(1).max(90).default(7),
  limit: z.coerce.number().int().min(1).max(50).default(20),
})

const auditQuerySchema = z.object({
  entityType: z.string().trim().max(40).optional(),
  entityId: z.string().trim().max(40).optional(),
  actor: z.string().regex(ID_PATTERN).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  mode: z.enum(['offset', 'cursor']).default('offset'),
  cursor: z.string().trim().max(200).optional(),
})

const mapAuditRow = (row) => ({
  id: String(row.id),
  action: row.action,
  entityType: row.entity_type,
  entityId: row.entity_id,
  actor: row.actor_user_id
    ? { id: String(row.actor_user_id), email: row.actor_email, name: row.actor_name }
    : null,
  before: row.before_data,
  after: row.after_data,
  ipAddress: row.ip_address,
  userAgent: row.user_agent,
  createdAt: row.created_at,
})

export function registerAdminOpsRoutes(app) {
  registerAdminTeamRoutes(app)

  app.get('/audit', async (request) => {
    const filters = parseQuery(auditQuerySchema, {
      entityType: pickString(request.query.entityType),
      entityId: pickString(request.query.entityId),
      actor: pickString(request.query.actor),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
      mode: pickString(request.query.mode) ?? 'offset',
      cursor: pickString(request.query.cursor),
    })
    const params = []
    const conditions = []
    if (filters.entityType) {
      params.push(filters.entityType)
      conditions.push(`l.entity_type = $${params.length}`)
    }
    if (filters.entityId) {
      params.push(filters.entityId)
      conditions.push(`l.entity_id = $${params.length}`)
    }
    if (filters.actor) {
      params.push(filters.actor)
      conditions.push(`l.actor_user_id = $${params.length}`)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

    if (filters.mode === 'cursor' || filters.cursor) {
      const keys = filters.cursor ? decodeCursor(filters.cursor) : null
      const cursorParams = [...params]
      let keyset = ''
      if (keys) {
        cursorParams.push(keys.createdAt, keys.id)
        const c = cursorParams.length - 1
        const d = cursorParams.length
        keyset = `(date_trunc('milliseconds', l.created_at), l.id) < ($${c}::timestamptz, $${d}::bigint)`
      }
      cursorParams.push(filters.limit + 1)
      const l = cursorParams.length
      const cursorWhere = keyset ? (where ? `${where} AND ${keyset}` : `WHERE ${keyset}`) : where
      const { rows } = await query(
        `SELECT l.*, u.email AS actor_email, u.display_name AS actor_name
           FROM admin_audit_log l
           LEFT JOIN users u ON u.id = l.actor_user_id
          ${cursorWhere}
          ORDER BY date_trunc('milliseconds', l.created_at) DESC, l.id DESC
          LIMIT $${l}`,
        cursorParams,
      )
      return cursorPage(rows, {
        limit: filters.limit,
        map: mapAuditRow,
        cursorOf: (row) =>
          encodeCursor([new Date(row.created_at).toISOString(), String(row.id)]),
      })
    }

    const listParams = [...params, filters.limit, filters.offset]
    const { rows } = await query(
      `SELECT l.*, u.email AS actor_email, u.display_name AS actor_name, ${TOTAL_COLUMN}
         FROM admin_audit_log l
         LEFT JOIN users u ON u.id = l.actor_user_id
         ${where}
        ORDER BY l.created_at DESC, l.id DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    )

    return listResponse(rows, {
      limit: filters.limit,
      offset: filters.offset,
      map: mapAuditRow,
      count: countTotal({ from: 'admin_audit_log l', where, params }),
    })
  })

  app.get('/notifications', async (request) => {
    const filters = parseQuery(outboxQuerySchema, {
      status: pickString(request.query.status),
      template: pickString(request.query.template),
      q: pickString(request.query.q),
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const [list, summary] = await Promise.all([
      listOutboxNotifications(filters),
      outboxSummary(),
    ])

    return {
      ...list,
      summary,
      delivery: {
        transport: config.notifications.transport,
        maxAttempts: config.notifications.maxAttempts,
      },
    }
  })

  app.post('/notifications/:id/retry', async (request) => {
    const id = parseId(request.params.id)
    return retryOutboxNotification({ id, request, logger: request.log })
  })

  app.get('/search-gaps', async (request) => {
    const filters = parseQuery(searchGapsQuerySchema, {
      scope: pickString(request.query.scope),
      days: pickString(request.query.days),
      limit: pickString(request.query.limit),
    })
    return listSearchGaps(filters)
  })

  registerAdminReportRoutes(app)
  registerAdminPushAndConfigRoutes(app)
}
