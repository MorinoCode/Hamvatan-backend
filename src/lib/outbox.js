import { config } from '../config.js'
import { withTransaction } from '../db/pool.js'

// صف اعلان‌های بازبینی: approve/reject/needs_info یک ردیف queued می‌سازند و
// dispatcher آن را به transport قابل‌تعویض می‌دهد. هیچ ارسال واقعی در تست‌ها
// انجام نمی‌شود؛ transport پیش‌فرض فقط لاگ بدون PII است.

const REASON_LABELS = {
  incomplete: 'اطلاعات ناقص',
  incompatible: 'ناسازگاری با جایگاه انتخابی',
  prohibited: 'محتوای غیرمجاز',
  duplicate: 'درخواست تکراری',
  other: 'سایر',
}

function statusUrl(token) {
  return `${config.appOrigin}/advertise/status/${encodeURIComponent(String(token))}`
}

/** صفحهٔ مدیریت/لغو هشدار جست‌وجو (توکن bearer داخل ایمیل). */
function alertUrl(token) {
  return `${config.appOrigin}/alerts/${encodeURIComponent(String(token ?? ''))}`
}

/** صفحه عمومی پیگیری آگهی کاربر (متفرقه/کاری). */
function listingStatusUrl(kind, token) {
  const segment = kind === 'job' ? 'job' : 'classified'
  return `${config.appOrigin}/post-ad/status/${segment}/${encodeURIComponent(String(token))}`
}

// این قالب‌ها توکن یک‌بارمصرف یا لینک مدیریت دارند؛ پس از ارسال موفق، payload
// پاک می‌شود تا توکن در جدول صف باقی نماند.
export const SENSITIVE_TEMPLATES = [
  'password_reset',
  'email_verification',
  'saved_alert_welcome',
  'saved_alert',
  'manage_link',
]

function tokenUrl(path, token) {
  return `${config.appOrigin}${path}?token=${encodeURIComponent(String(token ?? ''))}`
}

function singleLine(value, fallback = '') {
  const cleaned = String(value ?? '').replace(/[\r\n\0]+/g, ' ').trim()
  return cleaned || fallback
}

function titleOf(payload) {
  return singleLine(typeof payload?.title === 'string' ? payload.title : '', 'درخواست تبلیغ شما')
}

/**
 * قالب ثابت هر نتیجه‌ی بازبینی. خروجی null یعنی قالب ناشناخته است و dispatcher
 * ردیف را با وضعیت skipped می‌بندد (به‌جای تلاش بی‌پایان).
 */
export function renderNotification({ template, payload }) {
  const data = payload && typeof payload === 'object' ? payload : {}

  if (template === 'request_approved') {
    return {
      subject: `درخواست تبلیغ تأیید شد — ${titleOf(data)}`,
      text: [
        'سلام،',
        `درخواست تبلیغ «${titleOf(data)}» تأیید شد و آگهی شما در سایت نمایش داده می‌شود.`,
        'برای دیدن وضعیت و جزئیات، از لینک پیگیری زیر استفاده کنید:',
        statusUrl(data.publicToken ?? ''),
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'request_rejected') {
    const reason = REASON_LABELS[data.reason] ?? 'مشخص نشده'
    const note = typeof data.note === 'string' && data.note.trim() ? data.note.trim() : 'یادداشت بیشتری ثبت نشده است.'
    return {
      subject: `درخواست تبلیغ تأیید نشد — ${titleOf(data)}`,
      text: [
        'سلام،',
        `متأسفانه درخواست تبلیغ «${titleOf(data)}» تأیید نشد.`,
        `دلیل: ${reason}`,
        `توضیح بازبین: ${note}`,
        'می‌توانید پس از اصلاح، درخواست تازه‌ای ثبت کنید.',
        statusUrl(data.publicToken ?? ''),
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'request_needs_info') {
    const note = typeof data.note === 'string' && data.note.trim() ? data.note.trim() : 'لطفاً جزئیات درخواست را کامل کنید.'
    return {
      subject: `درخواست تبلیغ به اطلاعات بیشتری نیاز دارد — ${titleOf(data)}`,
      text: [
        'سلام،',
        `برای بررسی درخواست تبلیغ «${titleOf(data)}» به اطلاعات بیشتری نیاز داریم.`,
        `یادداشت بازبین: ${note}`,
        'پس از تکمیل اطلاعات، وضعیت درخواست را از لینک زیر پیگیری کنید:',
        statusUrl(data.publicToken ?? ''),
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'password_reset') {
    return {
      subject: 'بازیابی رمز عبور Hamvatan.se',
      text: [
        'سلام،',
        'برای تعیین رمز تازه از لینک زیر استفاده کنید. این لینک فقط یک بار کار می‌کند و زودی منقضی می‌شود.',
        tokenUrl('/reset-password', data.token),
        'اگر این درخواست را شما نداده‌اید، این ایمیل را نادیده بگیرید؛ رمز فعلی شما تغییر نمی‌کند.',
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'email_verification') {
    return {
      subject: 'تأیید ایمیل حساب Hamvatan.se',
      text: [
        'سلام،',
        'برای تأیید مالکیت این ایمیل، از لینک زیر استفاده کنید. این لینک فقط یک بار کار می‌کند.',
        tokenUrl('/verify-email', data.token),
        'اگر حساب نساخته‌اید، این ایمیل را نادیده بگیرید.',
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'listing_approved') {
    return {
      subject: `آگهی شما تأیید و منتشر شد — ${titleOf(data)}`,
      text: [
        'سلام،',
        `آگهی «${titleOf(data)}» تأیید شد و در سایت منتشر شد.`,
        'برای دیدن وضعیت، از لینک پیگیری زیر استفاده کنید:',
        listingStatusUrl(data.kind, data.publicToken ?? ''),
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'listing_rejected') {
    const reason = REASON_LABELS[data.reason] ?? 'مشخص نشده'
    const note =
      typeof data.note === 'string' && data.note.trim()
        ? data.note.trim()
        : 'یادداشت بیشتری ثبت نشده است.'
    return {
      subject: `آگهی شما تأیید نشد — ${titleOf(data)}`,
      text: [
        'سلام،',
        `متأسفانه آگهی «${titleOf(data)}» تأیید نشد.`,
        `دلیل: ${reason}`,
        `توضیح بازبین: ${note}`,
        'می‌توانید پس از اصلاح، آگهی تازه‌ای ثبت کنید:',
        listingStatusUrl(data.kind, data.publicToken ?? ''),
        '',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  // هشدار جست‌وجوی ذخیره‌شده: لینک مدیریت/لغو با همان توکنی است که صفحهٔ
  // `/alerts/:token` می‌خواند.
  if (template === 'saved_alert_welcome') {
    const filterLabel = singleLine(data.filterLabel, 'آگهی تازه')
    return {
      subject: `هشدار جست‌وجو فعال شد — ${filterLabel}`,
      text: [
        'سلام،',
        `هشدار جست‌وجوی شما ثبت شد: ${filterLabel}.`,
        'از این به بعد وقتی آگهی تازه‌ای با همین فیلترها منتشر شود، حداکثر یک ایمیل دوره‌ای می‌فرستیم.',
        'مدیریت یا لغو این هشدار:',
        alertUrl(data.token),
        '',
        'اگر این درخواست را شما نداده‌اید، از همین لینک لغو کنید؛ تا آن موقع ایمیلی نمی‌فرستیم.',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  if (template === 'saved_alert') {
    const items = Array.isArray(data.items) ? data.items : []
    if (!items.length) return null
    const more = data.hasMore ? '+' : ''
    const subjectLabel = singleLine(data.filterLabel, 'هشدار جست‌وجو')
    const bodyLabel = singleLine(data.filterLabel, 'جست‌وجوی شما')
    return {
      subject: `${items.length}${more} آگهی تازه — ${subjectLabel}`,
      text: [
        'سلام،',
        `آگهی‌های تازه‌ای که با هشدار «${bodyLabel}» جورند:`,
        '',
        ...items.map((item) => `- ${item.title}\n  ${item.url}`),
        ...(data.hasMore ? ['', 'آگهی‌های بیشتری هم منتشر شده؛ فهرست کامل را در سایت ببینید.'] : []),
        '',
        'مدیریت یا لغو این هشدار:',
        alertUrl(data.token),
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  // یادآوری داخلی تیم؛ به آگهی‌دهنده ارسال نمی‌شود.
  if (template === 'ad_request_overdue') {
    const hours = Number(data.ageHours ?? 0)
    return {
      subject: `درخواست تبلیغ بیش از ۴۸ ساعت بی‌پاسخ مانده — ${titleOf(data)}`,
      text: [
        'درخواست تبلیغ زیر از صف بازبینی عبور نکرده است:',
        `برند: ${singleLine(data.advertiserName, 'نامشخص')}`,
        `عنوان: ${titleOf(data)}`,
        `زمان انتظار: ${Number.isFinite(hours) ? hours : 0} ساعت`,
        '',
        'لطفاً در پنل مدیریت، تب «درخواست‌های آگهی» را بررسی کنید.',
        'Hamvatan.se',
      ].join('\n'),
    }
  }

  return null
}

/**
 * پیام خطا در دیتابیس ذخیره می‌شود؛ ایمیل و توکن نباید در آن بمانند.
 * متن هم کوتاه می‌شود تا ستون‌های لاگ/دیتابیس با پیام‌های طولانی پر نشوند.
 */
export function sanitizeTransportError(error) {
  return String(error?.message ?? error ?? 'transport_error')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '[token]')
    .slice(0, 300)
}

function retryDelayMs({ attempt, baseMs }) {
  if (!baseMs || baseMs <= 0) return 0
  const exponential = baseMs * 2 ** Math.max(0, attempt - 1)
  return Math.min(exponential, 24 * 60 * 60 * 1000)
}

/** transport واقعی ارسال نمی‌کند؛ فقط نام قالب را لاگ می‌کند (بدون گیرنده/توکن). */
export function createLogTransport(logger = console) {
  return {
    name: 'log',
    async send({ template }) {
      logger.info?.({ template }, 'outbox notification ready (log transport, not delivered)')
    },
  }
}

export function createNoopTransport() {
  return { name: 'noop', async send() {} }
}

/**
 * transport واقعی Resend: یک POST ساده به API، بدون SDK و بدون وابستگی تازه.
 *
 * فقط وقتی `OUTBOX_TRANSPORT=resend` باشد استفاده می‌شود و کلید/فرستنده از
 * config می‌آید. خطا فقط کد وضعیت HTTP را حمل می‌کند؛ متن خطای provider ممکن
 * است گیرنده یا جزئیات پیام را داشته باشد و نباید در `last_error` بنشیند.
 */
export function createResendTransport({
  apiKey,
  from,
  fetchImpl = globalThis.fetch,
  endpoint = 'https://api.resend.com/emails',
  timeoutMs = 10_000,
} = {}) {
  if (!apiKey) throw new Error('RESEND_API_KEY برای OUTBOX_TRANSPORT=resend لازم است')
  if (!from) throw new Error('MAIL_FROM برای OUTBOX_TRANSPORT=resend لازم است')

  return {
    name: 'resend',
    async send({ to, subject, text }) {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from, to, subject, text }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) throw new Error(`resend http ${response.status}`)
    },
  }
}

export function createTransport({ kind = config.notifications.transport, logger = console } = {}) {
  if (kind === 'noop') return createNoopTransport()
  if (kind === 'resend') {
    return createResendTransport({
      apiKey: config.notifications.resendApiKey,
      from: config.notifications.mailFrom,
    })
  }
  return createLogTransport(logger)
}

/**
 * یک batch از ردیف‌های سررسیده را claim و ارسال می‌کند.
 *
 * claim با `FOR UPDATE SKIP LOCKED` داخل تراکنش انجام می‌شود؛ پس دو dispatcher
 * هم‌زمان هرگز یک ردیف را دوبار نمی‌فرستند و اگر پروسه وسط ارسال بمیرد، تراکنش
 * rollback می‌شود و ردیف queued می‌ماند (at-least-once، بدون دوباره‌فرستی هم‌زمان).
 *
 * خطای transport تراکنش را خراب نمی‌کند (خطای JS است، نه SQL)؛ همان ردیف با
 * backoff به صف برمی‌گردد یا در صورت رسیدن به سقف تلاش، failed می‌شود.
 */
export async function dispatchOutboxBatch({
  transport,
  limit = config.notifications.batchSize,
  maxAttempts = config.notifications.maxAttempts,
  retryBaseMs = config.notifications.retryBaseMs,
  onlyIds = null,
  logger = console,
} = {}) {
  if (!transport) throw new Error('transport لازم است')

  const ids = Array.isArray(onlyIds) ? onlyIds.map((id) => String(id)) : null
  if (ids && ids.length === 0) return { claimed: 0, sent: 0, failed: 0, skipped: 0, retried: 0 }

  const result = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT id, recipient, template, payload, attempts
         FROM notification_outbox
        WHERE status = 'queued'
          AND attempts < $1
          AND (next_attempt_at IS NULL OR next_attempt_at <= now())
          AND ($3::bigint[] IS NULL OR id = ANY($3::bigint[]))
        ORDER BY created_at ASC, id ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED`,
      [maxAttempts, limit, ids],
    )

    const stats = { claimed: rows.length, sent: 0, failed: 0, skipped: 0, retried: 0 }

    for (const row of rows) {
      const attempts = Number(row.attempts) + 1
      const rendered = renderNotification({ template: row.template, payload: row.payload })

      if (!rendered) {
        await client.query(
          `UPDATE notification_outbox
              SET status = 'skipped', attempts = $2, last_error = 'unknown_template', updated_at = now(),
                  payload = CASE
                    WHEN template = ANY($3::text[]) THEN '{}'::jsonb
                    ELSE payload - 'token' - 'publicToken' - 'manageUrl'
                  END
            WHERE id = $1`,
          [row.id, attempts, SENSITIVE_TEMPLATES],
        )
        stats.skipped += 1
        continue
      }

      try {
        await transport.send({
          to: row.recipient,
          subject: rendered.subject,
          text: rendered.text,
          template: row.template,
        })
        await client.query(
          `UPDATE notification_outbox
              SET status = 'sent', attempts = $2, sent_at = now(), last_error = NULL,
                  next_attempt_at = NULL, updated_at = now(),
                  payload = CASE
                    WHEN template = ANY($3::text[]) THEN '{}'::jsonb
                    ELSE payload - 'token' - 'publicToken' - 'manageUrl'
                  END
            WHERE id = $1`,
          [row.id, attempts, SENSITIVE_TEMPLATES],
        )
        stats.sent += 1
      } catch (error) {
        const terminal = attempts >= maxAttempts
        const delayMs = terminal ? 0 : retryDelayMs({ attempt: attempts, baseMs: retryBaseMs })
        await client.query(
          `UPDATE notification_outbox
              SET status = $2, attempts = $3, last_error = $4, updated_at = now(),
                  next_attempt_at = $5,
                  payload = CASE
                    WHEN $6::boolean AND template = ANY($7::text[]) THEN '{}'::jsonb
                    WHEN $6::boolean THEN payload - 'token' - 'publicToken' - 'manageUrl'
                    ELSE payload
                  END
            WHERE id = $1`,
          [
            row.id,
            terminal ? 'failed' : 'queued',
            attempts,
            sanitizeTransportError(error),
            terminal ? null : new Date(Date.now() + delayMs),
            terminal,
            SENSITIVE_TEMPLATES,
          ],
        )
        if (terminal) stats.failed += 1
        else stats.retried += 1
      }
    }

    return stats
  })

  // فقط شمارش‌ها لاگ می‌شوند؛ ایمیل/توکن/محتوای پیام هرگز.
  if (result.claimed > 0) logger.info?.({ ...result }, 'outbox dispatch batch finished')

  return result
}
