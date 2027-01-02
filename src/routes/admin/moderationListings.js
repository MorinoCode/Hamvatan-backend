import { query, withTransaction } from '../../db/pool.js'
import { HttpError } from '../../lib/httpError.js'
import { recordAudit } from '../../lib/audit.js'
import { toAdminListing } from '../../lib/serialize.js'
import { enqueueNotification, safeEnqueuePush, unprocessable } from './shared.js'

export const LISTING_SOURCES = {
  classified: { table: 'classified_ads' },
  job: { table: 'job_ads' },
}

export const LISTING_SELECT = `
  SELECT 'classified' AS kind, a.id, a.title, a.description, a.status, a.created_at,
         a.version, a.contact_name, a.contact_email, a.contact_phone,
         a.price_amount, a.price_type::text,
         a.duplicate_of, a.review_note, a.rejection_reason, a.reviewed_at,
         a.published_at, a.expires_at,
         c.name_fa AS category_label, l.name_fa AS city_label,
         NULL::text AS company_name, NULL::text AS employment_type,
         NULL::numeric AS salary_min, NULL::numeric AS salary_max,
         (SELECT i.url FROM classified_ad_images i
           WHERE i.ad_id = a.id ORDER BY i.sort_order LIMIT 1) AS image_url
    FROM classified_ads a
    JOIN classified_categories c ON c.id = a.category_id
    LEFT JOIN locations l ON l.id = a.location_id
  UNION ALL
  SELECT 'job', j.id, j.title, j.description, j.status, j.created_at,
         j.version, NULL::text, j.contact_email, j.contact_phone,
         NULL::numeric, NULL::text,
         j.duplicate_of, j.review_note, j.rejection_reason, j.reviewed_at,
         j.published_at, j.expires_at,
         c.name_fa, l.name_fa,
         j.company_name, j.employment_type::text,
         j.salary_min, j.salary_max,
         NULL::text
    FROM job_ads j
    JOIN job_categories c ON c.id = j.category_id
    LEFT JOIN locations l ON l.id = j.location_id
`

export function listingKind(value) {
  const kind = String(value)
  if (!Object.prototype.hasOwnProperty.call(LISTING_SOURCES, kind)) {
    throw unprocessable({ kind: 'نوع آگهی معتبر نیست' })
  }
  return kind
}

export async function loadListing(kind, id) {
  const { rows } = await query(
    `SELECT * FROM (${LISTING_SELECT}) t WHERE t.kind = $1 AND t.id = $2`,
    [kind, id],
  )
  if (!rows[0]) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
  return toAdminListing(rows[0])
}

export async function approveListing({ kind, id, durationDays, version, request }) {
  const { table } = LISTING_SOURCES[kind]
  const reviewedBy = request.authUser.id

  await withTransaction(async (client) => {
    const { rows } = await client.query(`SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [id])
    const before = rows[0]
    if (!before) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
    if (version !== undefined && Number(version) !== Number(before.version)) {
      throw new HttpError(409, 'این آگهی هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }
    if (before.status !== 'pending_review') {
      throw new HttpError(409, 'این آگهی قبلاً بررسی شده است', { code: 'already_reviewed' })
    }

    await client.query(
      `UPDATE ${table}
          SET status = 'active', published_at = now(),
              expires_at = now() + ($2::int * interval '1 day'),
              expiry_reminded_at = NULL,
              reviewed_at = now(), reviewed_by = $3,
              version = version + 1, updated_at = now()
        WHERE id = $1`,
      [id, durationDays, reviewedBy],
    )

    await recordAudit({
      client,
      request,
      action: 'listing.approve',
      entityType: 'listing',
      entityId: id,
      before: { kind, status: before.status },
      after: { kind, status: 'active', durationDays },
    })

    if (before.contact_email) {
      await enqueueNotification(client, {
        requestId: null,
        recipient: before.contact_email,
        template: 'listing_approved',
        payload: { kind, title: before.title, publicToken: before.public_token },
      })
    }
  })

  const approvedListing = await loadListing(kind, id)
  const categoryTable = kind === 'job' ? 'job_categories' : 'classified_categories'
  const { rows: metaRows } = await query(
    `SELECT t.slug, c.slug AS category_slug, l.slug AS city_slug
       FROM ${table} t
       JOIN ${categoryTable} c ON c.id = t.category_id
       LEFT JOIN locations l ON l.id = t.location_id
      WHERE t.id = $1`,
    [id],
  )
  const meta = metaRows[0] ?? {}
  if (meta.slug) {
    await safeEnqueuePush(request, {
      entityType: kind,
      entityId: id,
      triggerKind: 'approve',
      channel: kind,
      categorySlug: meta.category_slug ?? null,
      citySlug: meta.city_slug ?? null,
      pushScope: 'category',
      title:
        kind === 'job'
          ? `آگهی کاری تازه: ${approvedListing.title}`
          : `آگهی متفرقه تازه: ${approvedListing.title}`,
      body: approvedListing.summary ?? approvedListing.description ?? approvedListing.title,
      targetUrl: kind === 'job' ? `/jobs/${meta.slug}` : `/classifieds/${meta.slug}`,
    })
  }
  return approvedListing
}

export async function rejectListing({ kind, id, note, reason, version, request }) {
  const { table } = LISTING_SOURCES[kind]

  await withTransaction(async (client) => {
    const { rows } = await client.query(`SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [id])
    const before = rows[0]
    if (!before) throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
    if (version !== undefined && Number(version) !== Number(before.version)) {
      throw new HttpError(409, 'این آگهی هم‌زمان تغییر کرده است؛ صفحه را تازه کنید', {
        code: 'stale_version',
      })
    }
    if (before.status !== 'pending_review') {
      throw new HttpError(409, 'این آگهی قبلاً بررسی شده است', { code: 'already_reviewed' })
    }

    await client.query(
      `UPDATE ${table}
          SET status = 'rejected', review_note = $2, rejection_reason = $3,
              reviewed_at = now(), reviewed_by = $4,
              version = version + 1, updated_at = now()
        WHERE id = $1`,
      [id, note, reason, request.authUser.id],
    )

    await recordAudit({
      client,
      request,
      action: 'listing.reject',
      entityType: 'listing',
      entityId: id,
      before: { kind, status: before.status },
      after: { kind, status: 'rejected', reason, note },
    })

    if (before.contact_email) {
      await enqueueNotification(client, {
        requestId: null,
        recipient: before.contact_email,
        template: 'listing_rejected',
        payload: {
          kind,
          title: before.title,
          reason,
          note,
          publicToken: before.public_token,
        },
      })
    }
  })

  return loadListing(kind, id)
}

export async function listingQueueSummary() {
  const { rows: summaryRows } = await query(
    `SELECT count(*) FILTER (WHERE status = 'pending_review')::int AS pending,
            count(*) FILTER (WHERE kind = 'classified'
                               AND status = 'pending_review')::int AS pending_classified,
            count(*) FILTER (WHERE kind = 'job'
                               AND status = 'pending_review')::int AS pending_job,
            count(*) FILTER (WHERE duplicate_of IS NOT NULL
                               AND status = 'pending_review')::int AS duplicates,
            count(*) FILTER (WHERE status = 'pending_review'
                               AND created_at < now() - interval '48 hours')::int AS overdue,
            floor(extract(epoch FROM now() - min(created_at)
                          FILTER (WHERE status = 'pending_review')))::int AS oldest_open_age_seconds
       FROM (${LISTING_SELECT}) t`,
  )
  const summary = summaryRows[0]
  return {
    pending: Number(summary.pending),
    pendingClassified: Number(summary.pending_classified),
    pendingJob: Number(summary.pending_job),
    duplicates: Number(summary.duplicates),
    overdue: Number(summary.overdue),
    oldestOpenAgeSeconds:
      summary.oldest_open_age_seconds === null ? null : Number(summary.oldest_open_age_seconds),
  }
}
