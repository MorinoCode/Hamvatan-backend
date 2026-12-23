import { config } from '../config.js'
import { query } from '../db/pool.js'
import { HttpError } from './httpError.js'
import { countTotal, listResponse, TOTAL_COLUMN } from './paginatedList.js'
import { createTransport, dispatchOutboxBatch } from './outbox.js'
import { recordAudit } from './audit.js'

// دیدِ مدیریتی صف اعلان‌ها: فهرست/شمارش برای پنل و «ارسال دوباره»ی دستی.
//
// قاعدهٔ امنیتی: `payload` هرگز خوانده یا برگردانده نمی‌شود. بعضی قالب‌ها
// (بازیابی رمز، تأیید ایمیل، هشدار جست‌وجو) توکن یک‌بارمصرف/لینک مدیریت در
// payload دارند و پنل فقط برای «چه ایمیلی، چه قالبی، چه وضعیتی» ساخته شده است.
// همان مسیری که dispatcher استفاده می‌کند برای ارسال دوباره هم به‌کار می‌رود تا
// رفتار (attempts، backoff، ماسک خطا، پاک‌شدن payload حساس) یکی بماند.

export const OUTBOX_STATUSES = ['queued', 'sent', 'skipped', 'failed']

const OUTBOX_COLUMNS = `id, request_id, recipient, template, status, attempts,
  last_error, sent_at, next_attempt_at, created_at, updated_at`

/** شکل امن ردیف برای پنل؛ بدون payload و بدون هیچ توکنی. */
export function toAdminNotification(row) {
  return {
    id: String(row.id),
    requestId: row.request_id === null || row.request_id === undefined ? null : String(row.request_id),
    recipient: row.recipient,
    template: row.template,
    status: row.status,
    attempts: Number(row.attempts ?? 0),
    lastError: row.last_error ?? null,
    sentAt: row.sent_at ?? null,
    nextAttemptAt: row.next_attempt_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * فهرست صف با فیلتر وضعیت/قالب و جست‌وجوی گیرنده.
 *
 * جست‌وجو با `strpos` انجام می‌شود نه `ILIKE` تا `%`/`_` ورودی الگو نشود؛
 * فهرست پنل با limit کوچک است، پس نبودِ ایندکس مخصوص جست‌وجو مشکلی نیست.
 */
export async function listOutboxNotifications({ status, template, q, limit, offset }) {
  const params = []
  const conditions = []
  if (status) {
    params.push(status)
    conditions.push(`status = $${params.length}`)
  }
  if (template) {
    params.push(template)
    conditions.push(`template = $${params.length}`)
  }
  if (q) {
    params.push(q.toLowerCase())
    conditions.push(`strpos(lower(recipient), $${params.length}) > 0`)
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const listParams = [...params, limit, offset]

  const { rows } = await query(
    `SELECT ${OUTBOX_COLUMNS}, ${TOTAL_COLUMN}
       FROM notification_outbox
       ${where}
      ORDER BY created_at DESC, id DESC
      LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams,
  )

  return listResponse(rows, {
    limit,
    offset,
    map: toAdminNotification,
    count: countTotal({ from: 'notification_outbox', where, params }),
  })
}

/**
 * شمارش کلی هر وضعیت + سن قدیمی‌ترین ردیف در صف/ناموفق.
 *
 * این اعداد مستقل از فیلترهای فهرست‌اند: هدر صفحه باید همیشه نشان دهد «در صف
 * چقدر است، چند تا شکست خورده» تا فیلتر روی «ناموفق» آن‌ها را پنهان نکند.
 */
export async function outboxSummary() {
  const { rows } = await query(
    `SELECT status, count(*)::int AS total,
            floor(extract(epoch FROM now() - min(created_at)))::int AS oldest_seconds
       FROM notification_outbox
      GROUP BY status`,
  )

  const summary = { queued: 0, sent: 0, skipped: 0, failed: 0 }
  let oldestQueuedSeconds = null
  let oldestFailedSeconds = null
  for (const row of rows) {
    if (row.status in summary) summary[row.status] = Number(row.total)
    if (row.status === 'queued') oldestQueuedSeconds = row.oldest_seconds
    if (row.status === 'failed') oldestFailedSeconds = row.oldest_seconds
  }

  return { counts: summary, oldestQueuedSeconds, oldestFailedSeconds }
}

/** فقط ردیف‌های شکست‌خورده/ردشده قابل ارسال دوباره‌اند. */
const RETRYABLE_STATUSES = ['failed', 'skipped']

/**
 * «ارسال دوباره»ی دستی یک اعلان.
 *
 * - فقط `failed`/`skipped` پذیرفته می‌شود؛ ردیف ارسال‌شده دوباره فرستاده نمی‌شود
 *   تا با یک کلیک، ایمیل تکراری به کاربر واقعی نرود (۴۰۹ با کد `not_retryable`).
 * - `attempts` صفر می‌شود تا بودجهٔ backoff تازه بگیرد؛ خود این تصمیم در audit
 *   ثبت می‌شود (چه کسی، چه زمانی، از چه وضعیتی).
 * - ارسال همان لحظه با همان dispatcher انجام می‌شود؛ اگر transport گرا ندهد،
 *   ردیف با خطای ماسک‌شده دوباره در صف می‌ماند، نه اینکه پنل بگوید موفق شد.
 * - اگر scheduler همان لحظه ردیف را claim کرده باشد، dispatcher چیزی برنمی‌دارد
 *   (`claimed: 0`) و وضعیت نهایی دوباره از دیتابیس خوانده می‌شود؛ پس پاسخ پنل
 *   همیشه وضعیت واقعی است، نه حدس.
 */
export async function retryOutboxNotification({
  id,
  request,
  transport,
  logger = console,
  // تزریق‌پذیر برای تست؛ پیش‌فرض همان DB و dispatcher واقعی است.
  runQuery = query,
  dispatch = dispatchOutboxBatch,
}) {
  const { rows } = await runQuery(
    `SELECT ${OUTBOX_COLUMNS} FROM notification_outbox WHERE id = $1`,
    [id],
  )
  const row = rows[0]
  if (!row) throw new HttpError(404, 'این اعلان پیدا نشد', { code: 'notification_not_found' })
  if (!RETRYABLE_STATUSES.includes(row.status)) {
    throw new HttpError(409, 'فقط اعلان ناموفق یا ردشده را می‌توان دوباره فرستاد', {
      code: 'not_retryable',
    })
  }

  const updated = await runQuery(
    `UPDATE notification_outbox
        SET status = 'queued', attempts = 0, next_attempt_at = now(), updated_at = now()
      WHERE id = $1 AND status = ANY($2::text[])
      RETURNING id`,
    [id, RETRYABLE_STATUSES],
  )
  if (updated.rowCount === 0) {
    throw new HttpError(409, 'فقط اعلان ناموفق یا ردشده را می‌توان دوباره فرستاد', {
      code: 'not_retryable',
    })
  }

  await recordAudit({
    request,
    action: 'notification.retry',
    entityType: 'notification',
    entityId: id,
    before: { status: row.status, attempts: Number(row.attempts ?? 0) },
    after: { status: 'queued', attempts: 0 },
  })

  const activeTransport = transport ?? createTransport({ logger })
  const result = await dispatch({
    transport: activeTransport,
    onlyIds: [id],
    logger,
  })

  const fresh = await runQuery(`SELECT ${OUTBOX_COLUMNS} FROM notification_outbox WHERE id = $1`, [id])

  return {
    item: toAdminNotification(fresh.rows[0] ?? row),
    dispatch: result,
    // پنل باید بتواند بگوید «ارسال واقعی انجام شد» یا «transport آزمایشی است».
    delivery: { transport: activeTransport.name, maxAttempts: config.notifications.maxAttempts },
  }
}
