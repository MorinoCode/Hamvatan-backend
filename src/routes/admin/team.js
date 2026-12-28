import { z } from 'zod'
import { config } from '../../config.js'
import { query, withTransaction } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { requireStepUp } from '../../lib/authGuard.js'
import { recordAudit } from '../../lib/audit.js'
import { revokeAllSessions } from '../../lib/session.js'
import { parseBody, parseQuery, pickString } from '../../lib/queryParams.js'
import { countTotal, listResponse, TOTAL_COLUMN } from '../../lib/paginatedList.js'
import { parseId, unprocessable, versionField } from './shared.js'

const teamPatchSchema = z.object({
  role: z.enum(['member', 'moderator', 'finance', 'admin']).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  version: versionField,
})

const teamQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})

function toTeamMember(row) {
  const openAssigned = Number(row.open_assigned ?? 0)
  return {
    id: String(row.id),
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    version: Number(row.version),
    emailVerified: Boolean(row.email_verified_at),
    twoFactorEnabled: Boolean(row.totp_enabled_at),
    lastLoginAt: row.last_login_at,
    createdAt: row.created_at,
    openAssigned,
    assignmentCapacity: config.team.assignmentCapacity,
    atCapacity: openAssigned >= config.team.assignmentCapacity,
  }
}

export function registerAdminTeamRoutes(app) {
  app.get('/team', async (request) => {
    const filters = parseQuery(teamQuerySchema, {
      limit: pickString(request.query.limit),
      offset: pickString(request.query.offset),
    })

    const { rows } = await query(
      `SELECT u.id, u.email, u.display_name, u.role, u.status, u.version,
              u.email_verified_at, u.totp_enabled_at, u.last_login_at, u.created_at,
              (SELECT count(*)::int
                 FROM ad_requests r
                WHERE r.assigned_to = u.id
                  AND r.status IN ('pending', 'needs_info')) AS open_assigned,
              ${TOTAL_COLUMN}
         FROM users u
        WHERE u.role IN ('admin', 'moderator', 'finance')
          AND u.status <> 'deleted'
        ORDER BY u.role, u.display_name, u.id DESC
        LIMIT $1 OFFSET $2`,
      [filters.limit, filters.offset],
    )

    return listResponse(rows, {
      limit: filters.limit,
      offset: filters.offset,
      map: toTeamMember,
      count: countTotal({
        from: 'users u',
        where: "WHERE u.role IN ('admin', 'moderator', 'finance') AND u.status <> 'deleted'",
      }),
    })
  })

  app.patch('/team/:id', { preHandler: requireStepUp() }, async (request) => {
    const id = parseId(request.params.id)
    const data = parseBody(teamPatchSchema, request.body ?? {})
    if (!data.role && !data.status) throw unprocessable({ role: 'حداقل یک تغییر لازم است' })
    if (
      id === String(request.authUser.id) &&
      (data.status === 'suspended' || (data.role && data.role !== 'admin'))
    ) {
      throw new HttpError(409, 'نمی‌توانید دسترسی حساب خودتان را حذف کنید', { code: 'self_lockout' })
    }

    return withTransaction(async (client) => {
      const runQuery = (sql, params) => client.query(sql, params)
      const { rows: currentRows } = await runQuery(
        'SELECT id, email, display_name, role, status, version, email_verified_at FROM users WHERE id = $1 FOR UPDATE',
        [id],
      )
      const current = currentRows[0]
      if (!current) throw new HttpError(404, 'این کاربر پیدا نشد', { code: 'not_found' })
      if (current.status === 'deleted') {
        throw new HttpError(409, 'این حساب حذف شده و قابل تغییر نیست', { code: 'account_deleted' })
      }
      if (Number(data.version) !== Number(current.version)) {
        throw new HttpError(409, 'این کاربر هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
          code: 'stale_version',
        })
      }

      const targetRole = data.role ?? current.role
      const targetStatus = data.status ?? current.status
      const isStaffRole = ['admin', 'moderator', 'finance'].includes(targetRole)
      if (isStaffRole && targetRole !== current.role && !current.email_verified_at) {
        throw unprocessable({ role: 'پیش از اعطای دسترسی مدیریتی، ایمیل کاربر باید تأیید شده باشد' })
      }
      if (isStaffRole && targetStatus !== 'active' && data.role && data.role !== current.role) {
        throw unprocessable({ status: 'فقط حساب فعال می‌تواند نقش مدیریتی بگیرد' })
      }

      // جلوگیری از قفل شدن سیستم در درخواست‌های هم‌زمان: حداقل یک مدیر فعال باید باقی بماند.
      if (
        current.role === 'admin' &&
        current.status === 'active' &&
        (targetRole !== 'admin' || targetStatus !== 'active')
      ) {
        const { rows: activeAdmins } = await runQuery(
          `SELECT id FROM users WHERE role = 'admin' AND status = 'active' FOR UPDATE`,
        )
        if (activeAdmins.length <= 1) {
          throw new HttpError(409, 'تنها مدیر فعال سیستم نمی‌تواند تعلیق یا تنزل نقش داده شود', {
            code: 'last_admin',
          })
        }
      }

      const { rows } = await runQuery(
        `UPDATE users
            SET role = COALESCE($2, role), status = COALESCE($3, status),
                version = version + 1, updated_at = now()
          WHERE id = $1 AND version = $4
          RETURNING id, email, display_name, role, status, version, email_verified_at, totp_enabled_at, last_login_at, created_at`,
        [id, data.role ?? null, data.status ?? null, data.version],
      )
      if (!rows[0]) {
        throw new HttpError(409, 'این کاربر هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
          code: 'stale_version',
        })
      }

      if (targetStatus === 'suspended' || targetRole !== current.role) {
        await revokeAllSessions(id, { runQuery })
        await runQuery('DELETE FROM two_factor_challenges WHERE user_id = $1', [id])
        await runQuery('DELETE FROM account_tokens WHERE user_id = $1', [id])
      }

      await recordAudit({
        client,
        request,
        action: 'team.update',
        entityType: 'user',
        entityId: id,
        before: current,
        after: rows[0],
      })
      return toTeamMember(rows[0])
    })
  })
}
