import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { closePool, query } from '../src/db/pool.js'
import {
  createLogTransport,
  createNoopTransport,
  createResendTransport,
  createTransport,
  dispatchOutboxBatch,
  renderNotification,
  sanitizeTransportError,
  SENSITIVE_TEMPLATES,
} from '../src/lib/outbox.js'
import {
  listOutboxNotifications,
  outboxSummary,
  retryOutboxNotification,
  toAdminNotification,
} from '../src/lib/outboxAdmin.js'

// صف اعلان: رندر همه قالب‌ها، ماسک خطا، claim/send/retry/skip و مسیر
// ارسال دوباره پنل. هر نتیجه روی ردیف دیتابیس یا خروجی transport سنجیده می‌شود.

const runId = randomUUID().slice(0, 8)
const recipient = `outbox-${runId}@example.test`
const logger = { info() {}, warn() {} }
let actorId

async function insertOutbox({ template, payload = {}, status = 'queued', attempts = 0 }) {
  const { rows } = await query(
    `INSERT INTO notification_outbox (recipient, template, payload, status, attempts)
     VALUES ($1, $2, $3::jsonb, $4, $5) RETURNING id`,
    [recipient, template, JSON.stringify(payload), status, attempts],
  )
  return String(rows[0].id)
}

before(async () => {
  await query('DELETE FROM notification_outbox WHERE recipient = $1', [recipient])
  // audit ارسال دوباره actor_user_id دارد و کلید خارجی به users؛ روی دیتابیس
  // تازه باید کاربر واقعی بسازیم، نه id فرضی ۱.
  const actor = await query(
    `INSERT INTO users (email, display_name, password_hash, role, status)
     VALUES ($1, 'Outbox Actor', 'scrypt$16384$8$1$c2FsdA==$aGFzaA==', 'admin', 'active')
     ON CONFLICT (email) DO UPDATE SET role = 'admin', status = 'active'
     RETURNING id`,
    [`outbox-actor-${runId}@example.test`],
  )
  actorId = actor.rows[0].id
})

after(async () => {
  await query('DELETE FROM notification_outbox WHERE recipient = $1', [recipient])
  await closePool()
})

test('every known notification template renders a subject and text', () => {
  const approved = renderNotification({
    template: 'request_approved',
    payload: { title: 'T', publicToken: 'tok' },
  })
  assert.match(approved.subject, /تأیید شد/)
  assert.match(approved.text, /advertise\/status\/tok/)

  const rejected = renderNotification({
    template: 'request_rejected',
    payload: { title: 'T', reason: 'duplicate', note: '  note  ', publicToken: 'tok' },
  })
  assert.match(rejected.text, /درخواست تکراری/)
  assert.match(rejected.text, /note/)

  const rejectedDefaults = renderNotification({
    template: 'request_rejected',
    payload: { title: '   ', note: null, publicToken: null },
  })
  assert.match(rejectedDefaults.text, /مشخص نشده/)
  assert.match(rejectedDefaults.text, /یادداشت بیشتری/)

  const needsInfo = renderNotification({
    template: 'request_needs_info',
    payload: { title: 'T', note: null, publicToken: 'tok' },
  })
  assert.match(needsInfo.text, /جزئیات درخواست/)

  assert.match(renderNotification({ template: 'password_reset', payload: { token: 'abc' } }).text, /reset-password\?token=abc/)
  assert.match(renderNotification({ template: 'email_verification', payload: { token: 'abc' } }).text, /verify-email\?token=abc/)
  assert.match(
    renderNotification({ template: 'listing_approved', payload: { kind: 'job', publicToken: 't' } }).text,
    /post-ad\/status\/job\/t/,
  )
  assert.match(
    renderNotification({ template: 'listing_approved', payload: { kind: 'classified', publicToken: 't' } }).text,
    /post-ad\/status\/classified\/t/,
  )
  assert.match(
    renderNotification({
      template: 'listing_rejected',
      payload: { kind: 'job', title: 'J', reason: 'other', note: '', publicToken: 't' },
    }).text,
    /سایر/,
  )
  assert.match(
    renderNotification({ template: 'saved_alert_welcome', payload: { filterLabel: 'Filter', token: 't' } }).text,
    /alerts\/t/,
  )
  assert.match(renderNotification({ template: 'saved_alert_welcome', payload: {} }).subject, /آگهی تازه/)
  const alert = renderNotification({
    template: 'saved_alert',
    payload: {
      filterLabel: 'F',
      token: 't',
      hasMore: true,
      items: [{ title: 'A', url: 'https://a' }],
    },
  })
  assert.match(alert.subject, /1\+ آگهی تازه/)
  assert.match(alert.text, /آگهی‌های بیشتری/)
  assert.equal(
    renderNotification({ template: 'saved_alert', payload: { items: [] } }),
    null,
  )
  assert.equal(renderNotification({ template: 'saved_alert', payload: null }), null)

  const overdue = renderNotification({
    template: 'ad_request_overdue',
    payload: { title: 'T', advertiserName: 'A', ageHours: '12' },
  })
  assert.match(overdue.text, /12 ساعت/)
  const overdueBad = renderNotification({
    template: 'ad_request_overdue',
    payload: { ageHours: 'not-a-number' },
  })
  assert.match(overdueBad.text, /0 ساعت/)

  assert.equal(renderNotification({ template: 'unknown', payload: {} }), null)
  assert.equal(renderNotification({ template: 'request_approved', payload: null }).subject.length > 0, true)
})

test('transport errors are masked and truncated', () => {
  assert.equal(sanitizeTransportError(new Error('failed for a@example.test')), 'failed for [email]')
  assert.equal(
    sanitizeTransportError('id 123e4567-e89b-12d3-a456-426614174000 leaked'),
    'id [token] leaked',
  )
  assert.equal(sanitizeTransportError(null), 'transport_error')
  assert.equal(sanitizeTransportError('x'.repeat(400)).length, 300)
})

test('log, noop, resend and configured transports have the expected contract', async () => {
  const logged = []
  const log = createLogTransport({ info: (data, message) => logged.push([data, message]) })
  assert.equal(log.name, 'log')
  await log.send({ template: 'request_approved' })
  assert.equal(logged[0][0].template, 'request_approved')

  const noop = createNoopTransport()
  assert.equal(noop.name, 'noop')
  assert.equal(await noop.send({}), undefined)

  let request
  const resend = createResendTransport({
    apiKey: 'key',
    from: 'from@example.test',
    fetchImpl: async (url, options) => {
      request = { url, options }
      return { ok: true, status: 200 }
    },
  })
  assert.equal(resend.name, 'resend')
  await resend.send({ to: recipient, subject: 'S', text: 'T' })
  assert.equal(request.url, 'https://api.resend.com/emails')
  assert.equal(request.options.headers.authorization, 'Bearer key')
  assert.match(request.options.body, /from@example.test/)

  assert.throws(() => createResendTransport({ from: 'x' }), /RESEND_API_KEY/)
  assert.throws(() => createResendTransport({ apiKey: 'x' }), /MAIL_FROM/)

  const failing = createResendTransport({
    apiKey: 'key',
    from: 'from@example.test',
    fetchImpl: async () => ({ ok: false, status: 500 }),
  })
  await assert.rejects(() => failing.send({ to: recipient }), /resend http 500/)

  assert.equal(createTransport({ kind: 'noop' }).name, 'noop')
  assert.equal(createTransport({ kind: 'log', logger }).name, 'log')
  // بدون RESEND_API_KEY همین انتخاب transport باید با پیام روشن رد شود،
  // نه اینکه بعداً در اولین ارسال ۵۰۰ بدهد.
  assert.throws(
    () => createTransport({ kind: 'resend' }),
    /RESEND_API_KEY/,
  )
})

test('dispatch sends, retries, fails terminally and skips unknown templates', async () => {
  const sentId = await insertOutbox({
    template: 'password_reset',
    payload: { token: 'secret-token' },
  })
  const retryId = await insertOutbox({ template: 'request_approved', payload: { title: 'R' } })
  const failedId = await insertOutbox({ template: 'request_approved', payload: { title: 'F' }, attempts: 1 })
  const skippedId = await insertOutbox({ template: 'not_a_template', payload: {} })

  const sentMessages = []
  let fail = true
  const transport = {
    name: 'test',
    async send(message) {
      if (fail && (message.template === 'request_approved')) throw new Error('boom for a@example.test')
      sentMessages.push(message)
    },
  }

  const first = await dispatchOutboxBatch({
    transport,
    limit: 10,
    maxAttempts: 2,
    retryBaseMs: 1,
    onlyIds: [sentId, retryId, failedId, skippedId],
    logger,
  })
  assert.equal(first.claimed, 4)
  assert.equal(first.sent, 1)
  assert.equal(first.retried, 1)
  assert.equal(first.failed, 1)
  assert.equal(first.skipped, 1)

  const sentRow = await query(
    'SELECT status, payload, last_error FROM notification_outbox WHERE id = $1',
    [sentId],
  )
  assert.equal(sentRow.rows[0].status, 'sent')
  assert.deepEqual(sentRow.rows[0].payload, {})

  const retried = await query('SELECT status, last_error, next_attempt_at FROM notification_outbox WHERE id = $1', [retryId])
  assert.equal(retried.rows[0].status, 'queued')
  assert.match(retried.rows[0].last_error, /\[email\]/)
  assert.ok(retried.rows[0].next_attempt_at)

  const failed = await query('SELECT status, last_error FROM notification_outbox WHERE id = $1', [failedId])
  assert.equal(failed.rows[0].status, 'failed')

  const skipped = await query('SELECT status, last_error FROM notification_outbox WHERE id = $1', [skippedId])
  assert.equal(skipped.rows[0].status, 'skipped')
  assert.equal(skipped.rows[0].last_error, 'unknown_template')

  fail = false
  await query('UPDATE notification_outbox SET next_attempt_at = now() WHERE id = $1', [retryId])
  const second = await dispatchOutboxBatch({
    transport,
    maxAttempts: 2,
    retryBaseMs: 1,
    onlyIds: [retryId],
    logger,
  })
  assert.equal(second.sent, 1)
  assert.ok(sentMessages.some((message) => message.template === 'request_approved'))

  const none = await dispatchOutboxBatch({ transport, onlyIds: [], logger })
  assert.deepEqual(none, { claimed: 0, sent: 0, failed: 0, skipped: 0, retried: 0 })

  await assert.rejects(() => dispatchOutboxBatch({ logger }), /transport لازم است/)
})

test('admin outbox list, summary and retry enforce status and expose safe rows', async () => {
  const id = await insertOutbox({ template: 'request_approved', payload: { title: 'Admin' }, status: 'failed' })
  const sentId = await insertOutbox({ template: 'request_approved', payload: {}, status: 'sent' })

  const list = await listOutboxNotifications({ status: 'failed', template: 'request_approved', q: recipient, limit: 10, offset: 0 })
  assert.ok(list.items.some((item) => item.id === id))
  assert.equal(list.items[0].payload, undefined)

  const emptyList = await listOutboxNotifications({ status: 'failed', template: 'request_approved', q: recipient, limit: 10, offset: 100 })
  assert.equal(emptyList.total >= 0, true)

  const summary = await outboxSummary()
  assert.ok(summary.counts.failed >= 1)

  const notifications = await listOutboxNotifications({ limit: 5, offset: 0 })
  assert.ok(notifications.items.every((item) => !('payload' in item)))

  const notFound = await retryOutboxNotification({
    id: '999999999',
    request: {},
    transport: createNoopTransport(),
    logger,
  }).catch((error) => error)
  assert.equal(notFound.statusCode, 404)

  const notRetryable = await retryOutboxNotification({
    id: sentId,
    request: {},
    transport: createNoopTransport(),
    logger,
  }).catch((error) => error)
  assert.equal(notRetryable.statusCode, 409)
  assert.equal(notRetryable.code, 'not_retryable')

  const retried = await retryOutboxNotification({
    id,
    request: { authUser: { id: Number(actorId) }, ip: '127.0.0.1', headers: {} },
    transport: createNoopTransport(),
    logger,
  })
  assert.equal(retried.item.status, 'sent')
  assert.equal(retried.dispatch.sent, 1)
  assert.equal(retried.delivery.transport, 'noop')
  await query('UPDATE notification_outbox SET status = $1 WHERE id = $2', ['failed', id])

  const safe = toAdminNotification({ id: 1, request_id: null, recipient, template: 'x', status: 'queued' })
  assert.equal(safe.requestId, null)
  assert.equal(safe.attempts, 0)
  assert.equal(SENSITIVE_TEMPLATES.includes('password_reset'), true)
})
