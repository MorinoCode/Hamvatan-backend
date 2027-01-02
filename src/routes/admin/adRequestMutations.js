import { z } from 'zod'
import { config } from '../../config.js'
import { withTransaction } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { recordAudit } from '../../lib/audit.js'
import { pickLeastLoadedAssignee } from '../../lib/assignment.js'
import { parseBody, SLUG_PATTERN } from '../../lib/queryParams.js'
import { assertCreativeConsistent } from '../../lib/adCreative.js'
import { placementFormatError } from '../../lib/placements.js'
import { normalizeEmail } from '../../lib/sanitize.js'
import {
  CREATIVE_TYPES,
  ID_PATTERN,
  isoDate,
  nullableDimension,
  nullableImageUrl,
  nullableUrl,
  optionalId,
  optionalNullableText,
  optionalText,
  parseId,
  text,
  unprocessable,
  versionField,
} from './shared.js'
import {
  approveRequest,
  loadAdRequest,
  needsInfoRequest,
  rejectRequest,
} from './adRequestActions.js'

const adRequestRejectSchema = z.object({
  note: optionalNullableText(500),
  reason: z.enum(['incomplete', 'incompatible', 'prohibited', 'duplicate', 'other']).optional(),
  version: versionField.optional(),
})

const adRequestContentSchema = z
  .object({
    advertiserName: text(120).refine((value) => value.length >= 2, 'نام برند باید حداقل ۲ نویسه باشد'),
    contactName: text(120).refine((value) => value.length >= 2, 'نام تماس باید حداقل ۲ نویسه باشد'),
    contactEmail: z
      .union([z.string(), z.null()])
      .transform((value) => {
        const trimmed = value ? value.trim() : ''
        return trimmed ? normalizeEmail(trimmed) : null
      })
      .refine(
        (value) =>
          value === null ||
          (value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)),
        'ایمیل معتبر نیست',
      )
      .default(null),
    contactPhone: optionalText(32),
    message: optionalText(1000),
    placementCode: z.string().trim().regex(SLUG_PATTERN, 'شناسه جایگاه معتبر نیست'),
    type: z.enum(['banner', 'sponsored-card', 'text-link']),
    title: optionalText(200),
    description: optionalText(600),
    sponsor: optionalText(120),
    imageUrl: nullableImageUrl,
    imageWidth: nullableDimension,
    imageHeight: nullableDimension,
    targetUrl: nullableUrl,
    ctaLabel: optionalText(40),
    version: versionField,
  })
  .refine((data) => Boolean(data.contactEmail || data.contactPhone), {
    path: ['contactPhone'],
    message: 'شماره تلفن یا ایمیل را وارد کنید',
  })

const adRequestMetaSchema = z.object({
  assignedTo: optionalId,
  internalNote: optionalText(1000),
  version: versionField,
})

const adRequestFairAssignSchema = z.object({
  version: versionField,
})

const approveSchema = z.object({
  startsAt: isoDate.optional(),
  durationDays: z.coerce.number().int().min(1).max(365).default(30),
  replaceCreativeId: optionalId,
  version: versionField.optional(),
  agreedAmount: z
    .union([z.number(), z.string(), z.null()])
    .transform((value) => (value === null || value === '' ? null : Number(value)))
    .refine(
      (value) => value === null || (Number.isFinite(value) && value >= 0 && value <= 99_999_999),
      'مبلغ توافق‌شده معتبر نیست',
    )
    .optional(),
})

const bulkSchema = z.object({
  ids: z.array(z.string().regex(ID_PATTERN)).min(1).max(50),
  action: z.enum(['approve', 'reject', 'needs_info']),
  note: optionalText(500),
  reason: z.enum(['incomplete', 'incompatible', 'prohibited', 'duplicate', 'other']).optional(),
  durationDays: z.coerce.number().int().min(1).max(365).default(30),
})

export function registerAdminAdRequestMutationRoutes(app) {
  app.post('/ad-requests/:id/approve', async (request) => {
    const id = parseId(request.params.id)
    const options = parseBody(approveSchema, request.body ?? {})
    return approveRequest({ id, options, request })
  })

  app.post('/ad-requests/:id/reject', async (request) => {
    const id = parseId(request.params.id)
    const body = parseBody(adRequestRejectSchema, request.body ?? {})
    return rejectRequest({ id, note: body.note, reason: body.reason, version: body.version, request })
  })

  app.post('/ad-requests/:id/needs-info', async (request) => {
    const id = parseId(request.params.id)
    const body = parseBody(adRequestRejectSchema, request.body ?? {})
    if (!body.note) throw unprocessable({ note: 'توضیح لازم است تا برای آگهی‌دهنده ارسال شود' })
    return needsInfoRequest({ id, note: body.note, version: body.version, request })
  })

  app.patch('/ad-requests/:id/content', async (request) => {
    const id = parseId(request.params.id)
    const data = parseBody(adRequestContentSchema, request.body ?? {})

    await withTransaction(async (client) => {
      const { rows } = await client.query('SELECT * FROM ad_requests WHERE id = $1 FOR UPDATE', [id])
      const current = rows[0]
      if (!current) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
      if (!['pending', 'needs_info'].includes(current.status)) {
        throw new HttpError(409, 'این درخواست بسته شده است', { code: 'already_reviewed' })
      }
      if (Number(data.version) !== Number(current.version)) {
        throw new HttpError(409, 'این درخواست هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
          code: 'stale_version',
        })
      }

      const { rows: placementRows } = await client.query(
        'SELECT id, code, label_fa, max_items, allowed_types FROM ad_placements WHERE code = $1 AND is_active',
        [data.placementCode],
      )
      const placement = placementRows[0]
      if (!placement) throw unprocessable({ placementCode: 'این جایگاه وجود ندارد یا غیرفعال است' })
      const formatError = placementFormatError([placement], data.type)
      if (formatError) throw unprocessable({ type: formatError })
      assertCreativeConsistent({
        type: data.type,
        title: data.title,
        description: data.description,
        imageUrl: data.imageUrl,
        imageWidth: data.imageWidth,
        imageHeight: data.imageHeight,
      })

      await client.query(
        `UPDATE ad_requests
            SET advertiser_name = $2, contact_name = $3, contact_email = $4,
                contact_phone = $16, message = $17,
                placement_code = $5, type = $6, title = $7, description = $8,
                sponsor = $9, image_url = $10, image_width = $11, image_height = $12,
                target_url = $13, cta_label = $14,
                status = CASE WHEN status = 'needs_info' THEN 'pending'::ad_request_status ELSE status END,
                review_note = NULL, rejection_reason = NULL,
                version = version + 1, updated_at = now()
          WHERE id = $1 AND version = $15`,
        [
          id,
          data.advertiserName,
          data.contactName,
          data.contactEmail,
          data.placementCode,
          CREATIVE_TYPES[data.type],
          data.title ?? null,
          data.description ?? null,
          data.sponsor ?? null,
          data.imageUrl ?? null,
          data.imageWidth ?? null,
          data.imageHeight ?? null,
          data.targetUrl,
          data.ctaLabel ?? null,
          data.version,
          data.contactPhone ?? null,
          data.message ?? null,
        ],
      )
      await recordAudit({
        client,
        request,
        action: 'request.content_update',
        entityType: 'ad_request',
        entityId: id,
        before: { status: current.status, version: current.version },
        after: { ...data, status: current.status === 'needs_info' ? 'pending' : current.status },
      })
    })

    return loadAdRequest(id)
  })

  app.patch('/ad-requests/:id/meta', async (request) => {
    const id = parseId(request.params.id)
    const data = parseBody(adRequestMetaSchema, request.body ?? {})

    await withTransaction(async (client) => {
      const { rows } = await client.query('SELECT * FROM ad_requests WHERE id = $1 FOR UPDATE', [id])
      const current = rows[0]
      if (!current) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
      if (Number(data.version) !== Number(current.version)) {
        throw new HttpError(409, 'این درخواست هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
          code: 'stale_version',
        })
      }

      const previousAssignee = current.assigned_to ? String(current.assigned_to) : null
      const nextAssignee = data.assignedTo ?? null

      if (nextAssignee) {
        const { rows: assignee } = await client.query(
          "SELECT id FROM users WHERE id = $1 AND status = 'active' AND role IN ('admin', 'moderator')",
          [nextAssignee],
        )
        if (!assignee[0]) throw unprocessable({ assignedTo: 'این کاربر قابل تخصیص نیست' })
      }

      if (nextAssignee && nextAssignee !== previousAssignee) {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('ad_request_assignment'))")
        const capacity = config.team.assignmentCapacity
        const { rows: load } = await client.query(
          `SELECT count(*)::int AS open_assigned
             FROM ad_requests
            WHERE assigned_to = $1
              AND status IN ('pending', 'needs_info')
              AND id <> $2`,
          [nextAssignee, id],
        )
        const openAssigned = Number(load[0].open_assigned)
        if (openAssigned >= capacity) {
          throw new HttpError(
            409,
            `ظرفیت واگذاری این عضو پر است (${openAssigned} از ${capacity} درخواست باز)`,
            {
              code: 'assignee_at_capacity',
              fields: { assignedTo: 'ظرفیت واگذاری این عضو پر است' },
            },
          )
        }
      }

      await client.query(
        `UPDATE ad_requests
            SET assigned_to = $2, internal_note = $3, version = version + 1, updated_at = now()
          WHERE id = $1 AND version = $4`,
        [id, data.assignedTo ?? null, data.internalNote ?? null, data.version],
      )
      await recordAudit({
        client,
        request,
        action: 'request.meta_update',
        entityType: 'ad_request',
        entityId: id,
        before: { assignedTo: current.assigned_to, internalNote: current.internal_note },
        after: { assignedTo: data.assignedTo ?? null, internalNote: data.internalNote ?? null },
      })
    })

    return loadAdRequest(id)
  })

  app.post('/ad-requests/:id/assign-fair', async (request) => {
    const id = parseId(request.params.id)
    const data = parseBody(adRequestFairAssignSchema, request.body ?? {})
    const capacity = config.team.assignmentCapacity

    await withTransaction(async (client) => {
      const { rows } = await client.query('SELECT * FROM ad_requests WHERE id = $1 FOR UPDATE', [id])
      const current = rows[0]
      if (!current) throw new HttpError(404, 'این درخواست پیدا نشد', { code: 'not_found' })
      if (Number(data.version) !== Number(current.version)) {
        throw new HttpError(409, 'این درخواست هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
          code: 'stale_version',
        })
      }
      if (!['pending', 'needs_info'].includes(current.status)) {
        throw new HttpError(409, 'این درخواست دیگر در صف باز نیست', { code: 'already_reviewed' })
      }

      await client.query("SELECT pg_advisory_xact_lock(hashtext('ad_request_assignment'))")

      const { rows: candidates } = await client.query(
        `SELECT u.id, u.email, u.display_name, u.role,
                (SELECT count(*)::int
                   FROM ad_requests r
                  WHERE r.assigned_to = u.id
                    AND r.status IN ('pending', 'needs_info')) AS open_assigned
           FROM users u
          WHERE u.status = 'active' AND u.role IN ('admin', 'moderator')
          ORDER BY open_assigned ASC, u.id ASC`,
      )

      if (!candidates.length) {
        throw new HttpError(409, 'هیچ عضو فعالی برای واگذاری نیست', { code: 'no_eligible_assignee' })
      }

      const target = pickLeastLoadedAssignee(candidates, capacity)
      if (!target) {
        throw new HttpError(
          409,
          `ظرفیت واگذاری همه اعضای تیم پر است (${capacity} درخواست باز برای هر نفر)`,
          { code: 'team_capacity_exhausted' },
        )
      }

      await client.query(
        `UPDATE ad_requests
            SET assigned_to = $2, version = version + 1, updated_at = now()
          WHERE id = $1`,
        [id, target.id],
      )
      await recordAudit({
        client,
        request,
        action: 'request.assign_fair',
        entityType: 'ad_request',
        entityId: id,
        before: { assignedTo: current.assigned_to ? String(current.assigned_to) : null },
        after: {
          assignedTo: String(target.id),
          openAssigned: Number(target.open_assigned),
          capacity,
        },
      })
    })

    return loadAdRequest(id)
  })

  app.post('/ad-requests/bulk', async (request) => {
    const body = parseBody(bulkSchema, request.body ?? {})
    if (body.action === 'needs_info' && !body.note) {
      throw unprocessable({ note: 'توضیح لازم است تا برای آگهی‌دهنده ارسال شود' })
    }
    const results = []
    for (const rawId of body.ids) {
      const id = parseId(rawId)
      try {
        if (body.action === 'approve') {
          await approveRequest({ id, options: { durationDays: body.durationDays }, request })
        } else if (body.action === 'reject') {
          await rejectRequest({ id, note: body.note, reason: body.reason, request })
        } else {
          await needsInfoRequest({ id, note: body.note, request })
        }
        results.push({ id: rawId, ok: true })
      } catch (error) {
        results.push({
          id: rawId,
          ok: false,
          code: error instanceof HttpError ? error.code : 'processing_failed',
          message:
            error instanceof HttpError ? error.message : 'پردازش این درخواست با خطا روبه‌رو شد',
        })
      }
    }
    return {
      action: body.action,
      succeeded: results.filter((item) => item.ok).length,
      failed: results.filter((item) => !item.ok).length,
      results,
    }
  })
}
