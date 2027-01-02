import { query, withTransaction } from '../db/pool.js'
import { HttpError } from './httpError.js'
import { recordAudit } from './audit.js'
import { toAdminContentReport } from './serialize.js'

// گزارش تخلف محتوای عمومی + رسیدگی پنل.
//
// هدف گزارش فقط از این سه نوع است و نام جدول/ویو هرگز از ورودی کلاینت نمی‌آید.
// محتوای غیرعمومی گزارش‌پذیر نیست (۴۰۴)، تا فرم گزارش راهی برای کاوش ردیف‌های
// پیش‌نویس یا منقضی نباشد.

export const REPORT_TARGET_TYPES = ['classified', 'job', 'news', 'business']
export const REPORT_REASONS = ['scam', 'spam', 'copyright', 'inappropriate', 'other']

const TARGETS = {
  classified: {
    table: 'classified_ads',
    titleColumn: 'title',
    url: (slug) => `/classifieds/${slug}`,
    publicCondition: "status = 'active' AND published_at <= now() AND (expires_at IS NULL OR expires_at > now())",
  },
  job: {
    table: 'job_ads',
    titleColumn: 'title',
    url: (slug) => `/jobs/${slug}`,
    publicCondition: "status = 'active' AND published_at <= now() AND (expires_at IS NULL OR expires_at > now())",
  },
  news: {
    // همان ویو عمومی اخبار؛ خبر draft/archived اصلاً در آن نیست.
    table: 'published_news',
    titleColumn: 'title',
    url: (slug) => `/news/${slug}`,
    publicCondition: null,
  },
  business: {
    // همان ویو عمومی کسب‌وکارها؛ پروفایل منتشرنشده گزارش‌پذیر نیست.
    table: 'published_businesses',
    titleColumn: 'name',
    url: (slug) => `/businesses/${slug}`,
    publicCondition: null,
  },
}

function targetConfig(type) {
  const config = TARGETS[type]
  if (!config) throw new HttpError(422, 'نوع محتوای گزارش‌شده معتبر نیست', { code: 'invalid_target' })
  return config
}

/**
 * ثبت گزارش عمومی. گزارش تکراری یک ردیف جدید نمی‌سازد؛ شمارنده و آخرین
 * دلیل/توضیح را به‌روز می‌کند و اگر ردیف قبلاً بسته شده بود دوباره باز می‌شود.
 */
export async function createContentReport({ targetType, targetId, reason, details, reporterEmail }) {
  const target = targetConfig(targetType)
  const where = target.publicCondition ? `AND ${target.publicCondition}` : ''
  const { rows } = await query(
    `SELECT id, slug, ${target.titleColumn} AS title FROM ${target.table} WHERE id = $1::bigint ${where}`,
    [targetId],
  )
  const row = rows[0]
  if (!row) {
    throw new HttpError(404, 'این محتوا پیدا نشد یا دیگر منتشر نمی‌شود', {
      code: 'target_not_found',
    })
  }

  const saved = await withTransaction(async (client) => {
    const { rows: upserted } = await client.query(
      `INSERT INTO content_reports
         (target_type, target_id, target_slug, target_title, target_url,
          reason, details, reporter_email)
       VALUES ($1, $2::bigint, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (target_type, target_id) DO UPDATE
         SET target_slug = EXCLUDED.target_slug,
             target_title = EXCLUDED.target_title,
             target_url = EXCLUDED.target_url,
             reason = EXCLUDED.reason,
             details = CASE
               WHEN content_reports.status <> 'open' THEN EXCLUDED.details
               ELSE COALESCE(EXCLUDED.details, content_reports.details)
             END,
             reporter_email = COALESCE(content_reports.reporter_email, EXCLUDED.reporter_email),
             status = 'open',
             action_taken = NULL,
             resolution_note = NULL,
             resolved_at = NULL,
             resolved_by = NULL,
             report_count = content_reports.report_count + 1,
             last_reported_at = now(),
             updated_at = now()
       RETURNING id, report_count`,
      [
        targetType,
        targetId,
        row.slug,
        row.title,
        target.url(row.slug),
        reason,
        details ?? null,
        reporterEmail ?? null,
      ],
    )

    await client.query(
      `INSERT INTO content_report_submissions
         (report_id, reason, details, reporter_email)
       VALUES ($1, $2, $3, $4)`,
      [upserted[0].id, reason, details ?? null, reporterEmail ?? null],
    )
    return upserted[0]
  })

  return { id: String(saved.id), reportCount: Number(saved.report_count) }
}

const REPORT_SELECT = `
  SELECT r.*, u.display_name AS resolved_by_name
    FROM content_reports r
    LEFT JOIN users u ON u.id = r.resolved_by
`

export async function loadContentReport(id) {
  const { rows } = await query(`${REPORT_SELECT} WHERE r.id = $1::bigint`, [id])
  if (!rows[0]) throw new HttpError(404, 'این گزارش پیدا نشد', { code: 'not_found' })
  return toAdminContentReport(rows[0])
}

/** برداشتن محتوا همیشه soft است؛ هیچ ردیفی از جدول محتوا حذف نمی‌شود. */
async function takeDownTarget(client, { targetType, targetId, note, reviewedBy, request }) {
  const target = targetConfig(targetType)

  if (targetType === 'news') {
    const { rows } = await client.query(
      `UPDATE news_articles
          SET status = 'archived', updated_at = now()
        WHERE id = $1::bigint AND status = 'published'
        RETURNING slug, title`,
      [targetId],
    )
    if (!rows[0]) return { removed: false, title: null }
    await recordAudit({
      client,
      request,
      action: 'news.archive',
      entityType: 'news',
      entityId: targetId,
      before: { status: 'published', slug: rows[0].slug },
      after: { status: 'archived', reason: 'content_report', note: note ?? null },
    })
    return { removed: true, title: rows[0].title }
  }

  if (targetType === 'business') {
    const { rows } = await client.query(
      `UPDATE companies
          SET is_published = false, updated_at = now()
        WHERE id = $1::bigint AND is_published = true
        RETURNING slug, name`,
      [targetId],
    )
    if (!rows[0]) return { removed: false, title: null }
    await recordAudit({
      client,
      request,
      action: 'business.unpublish',
      entityType: 'business',
      entityId: targetId,
      before: { isPublished: true, slug: rows[0].slug },
      after: { isPublished: false, reason: 'content_report', note: note ?? null },
    })
    return { removed: true, title: rows[0].name }
  }

  const noteText = note ?? 'این آگهی پس از گزارش تخلف برداشته شد'
  const { rows } = await client.query(
    `UPDATE ${target.table}
        SET status = 'rejected',
            rejection_reason = 'prohibited',
            review_note = $2,
            reviewed_at = now(),
            reviewed_by = $3,
            version = version + 1,
            updated_at = now()
      WHERE id = $1::bigint AND status = 'active'
      RETURNING slug, title, contact_email, public_token`,
    [targetId, noteText, reviewedBy],
  )
  if (!rows[0]) return { removed: false, title: null }

  await recordAudit({
    client,
    request,
    action: 'listing.takedown',
    entityType: 'listing',
    entityId: targetId,
    before: { kind: targetType, status: 'active' },
    after: { kind: targetType, status: 'rejected', reason: 'content_report', note: noteText },
  })

  // آگهی‌دهنده باید بداند چرا آگهی برداشته شد؛ ایمیل فقط در همان صف outbox
  // ثبت می‌شود و ارسالش کار dispatcher است.
  if (rows[0].contact_email) {
    await client.query(
      `INSERT INTO notification_outbox (request_id, recipient, template, payload)
       VALUES (NULL, $1, 'listing_rejected', $2::jsonb)`,
      [
        rows[0].contact_email,
        JSON.stringify({
          kind: targetType,
          title: rows[0].title,
          reason: 'prohibited',
          note: noteText,
          publicToken: rows[0].public_token,
        }),
      ],
    )
  }

  return { removed: true, title: rows[0].title }
}

/**
 * رسیدگی به گزارش: `remove` محتوا را soft حذف می‌کند، `dismiss` آن را سالم
 * اعلام می‌کند. هر دو تصمیم در audit ثبت می‌شوند و ردیف گزارش باقی می‌ماند.
 */
export async function resolveContentReport({ id, action, note, request }) {
  const reviewedBy = request.authUser?.id ?? null

  await withTransaction(async (client) => {
    const { rows } = await client.query(
      'SELECT * FROM content_reports WHERE id = $1::bigint FOR UPDATE',
      [id],
    )
    const report = rows[0]
    if (!report) throw new HttpError(404, 'این گزارش پیدا نشد', { code: 'not_found' })
    if (report.status !== 'open') {
      throw new HttpError(409, 'این گزارش قبلاً بررسی شده است', { code: 'already_reviewed' })
    }
    if (
      action === 'remove' &&
      (report.target_type === 'news' || report.target_type === 'business') &&
      request.authUser?.role !== 'admin'
    ) {
      throw new HttpError(
        403,
        report.target_type === 'news'
          ? 'برداشتن خبر فقط در اختیار مدیر اصلی است'
          : 'برداشتن کسب‌وکار فقط در اختیار مدیر اصلی است',
        { code: 'forbidden' },
      )
    }

    const takedown =
      action === 'remove'
        ? await takeDownTarget(client, {
            targetType: report.target_type,
            targetId: report.target_id,
            note,
            reviewedBy,
            request,
          })
        : { removed: false, title: null }

    const actionTaken = action === 'remove' ? (takedown.removed ? 'removed' : 'none') : 'none'
    const status = action === 'remove' ? 'resolved' : 'dismissed'

    await client.query(
      `UPDATE content_reports
          SET status = $2,
              action_taken = $3,
              resolution_note = $4,
              resolved_at = now(),
              resolved_by = $5,
              updated_at = now()
        WHERE id = $1::bigint`,
      [id, status, actionTaken, note ?? null, reviewedBy],
    )

    await recordAudit({
      client,
      request,
      action: action === 'remove' ? 'report.remove' : 'report.dismiss',
      entityType: 'report',
      entityId: id,
      before: { status: 'open', targetType: report.target_type, targetId: String(report.target_id) },
      after: {
        status,
        actionTaken,
        targetTitle: report.target_title,
        note: note ?? null,
        contentRemoved: takedown.removed,
      },
    })
  })

  return loadContentReport(id)
}
