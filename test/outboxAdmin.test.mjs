import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { closePool, query } from '../src/db/pool.js'
import { canAccessAdminRoute } from '../src/lib/adminPolicy.js'
import {
  listOutboxNotifications,
  outboxSummary,
  retryOutboxNotification,
} from '../src/lib/outboxAdmin.js'

// صف اعلان‌ها روی دیتابیس واقعی آزموده می‌شود؛ هر ردیف marker مخصوص همین اجرا
// دارد و در پایان همان اجرا پاک می‌شود (audit عمداً می‌ماند، مثل بقیهٔ تست‌ها).

const runId = randomUUID()
const TOKEN = '22222222-2222-4222-8222-222222222222'
const RECIPIENT = `outbox-admin-${runId.slice(0, 8)}@example.test`
const logger = { info() {}, warn() {} }

async function enqueue({ status = 'queued', attempts = 0, template = 'request_approved' } = {}) {
  const { rows } = await query(
    `INSERT INTO notification_outbox (request_id, recipient, template, payload, status, attempts, last_error)
     VALUES (NULL, $1, $2, $3::jsonb, $4, $5, $6)
     RETURNING id`,
    [
      RECIPIENT,
      template,
      JSON.stringify({ marker: runId, title: `اعلان تست ${runId.slice(0, 4)}`, publicToken: TOKEN }),
      status,
      attempts,
      status === 'failed' ? 'resend http 500' : null,
    ],
  )
  return String(rows[0].id)
}

async function readRow(id) {
  const { rows } = await query('SELECT * FROM notification_outbox WHERE id = $1', [id])
  return rows[0]
}

function recordingTransport() {
  const calls = []
  return {
    calls,
    transport: {
      name: 'recording',
      async send(message) {
        calls.push(message)
      },
    },
  }
}

test.after(async () => {
  await query("DELETE FROM notification_outbox WHERE payload->>'marker' = $1", [runId])
  await closePool()
})

test('فهرست صف فقط ردیف‌های فیلترشده را می‌دهد و payload/توکن را لو نمی‌دهد', async () => {
  const failedId = await enqueue({ status: 'failed', attempts: 5 })
  const queuedId = await enqueue({ status: 'queued' })

  const page = await listOutboxNotifications({
    status: 'failed',
    q: RECIPIENT,
    limit: 10,
    offset: 0,
  })

  assert.equal(page.total, 1, 'only the failed row matches the status filter')
  assert.equal(page.items.length, 1)
  const item = page.items[0]
  assert.equal(item.id, failedId)
  assert.equal(item.status, 'failed')
  assert.equal(item.attempts, 5)
  assert.equal(item.lastError, 'resend http 500')
  // هیچ فیلد حساسی در پاسخ نیست: نه payload، نه توکن داخل آن.
  assert.equal('payload' in item, false)
  assert.doesNotMatch(JSON.stringify(page), new RegExp(TOKEN))
  assert.equal(queuedId.length > 0, true)
})

test('شمارش وضعیت‌ها کلی است و با فیلتر فهرست تغییر نمی‌کند', async () => {
  await enqueue({ status: 'failed', attempts: 5 })
  const summary = await outboxSummary()

  assert.ok(summary.counts.failed >= 1)
  assert.equal(typeof summary.counts.queued, 'number')
  assert.ok(summary.oldestFailedSeconds === null || summary.oldestFailedSeconds >= 0)
})

test('ارسال دوباره ردیف ناموفق: attempts صفر، ارسال با همان dispatcher، ثبت در audit', async () => {
  const id = await enqueue({ status: 'failed', attempts: 5 })
  const { transport, calls } = recordingTransport()

  const result = await retryOutboxNotification({
    id,
    request: { authUser: { id: null }, headers: {}, ip: null },
    transport,
    logger,
  })

  assert.equal(calls.length, 1, 'همان یک ردیف یک بار فرستاده شد')
  assert.equal(result.dispatch.sent, 1)
  assert.equal(result.delivery.transport, 'recording')
  assert.equal(result.item.status, 'sent')
  assert.equal(result.item.sentAt !== null, true)

  const row = await readRow(id)
  assert.equal(row.status, 'sent')
  assert.equal(row.attempts, 1, 'بودجهٔ تلاش تازه شروع شده است')

  const { rows: audits } = await query(
    `SELECT before_data, after_data FROM admin_audit_log
      WHERE action = 'notification.retry' AND entity_type = 'notification' AND entity_id = $1`,
    [id],
  )
  assert.equal(audits.length, 1)
  assert.equal(audits[0].before_data.status, 'failed')
  assert.equal(audits[0].after_data.status, 'queued')
})

test('ردیف ارسال‌شده قابل ارسال دوباره نیست (۴۰۹، بدون ایمیل تکراری)', async () => {
  const id = await enqueue({ status: 'sent', attempts: 1 })
  const { transport, calls } = recordingTransport()

  await assert.rejects(
    retryOutboxNotification({
      id,
      request: { authUser: { id: null }, headers: {}, ip: null },
      transport,
      logger,
    }),
    (error) => error.statusCode === 409 && error.code === 'not_retryable',
  )

  assert.equal(calls.length, 0)
  const row = await readRow(id)
  assert.equal(row.status, 'sent')
})

test('خطای transport در ارسال دوباره ماسک می‌شود و ردیف در صف می‌ماند', async () => {
  const id = await enqueue({ status: 'failed', attempts: 5 })
  const failing = {
    name: 'failing',
    async send() {
      throw new Error(`smtp 550 for ${RECIPIENT} token ${TOKEN}`)
    },
  }

  const result = await retryOutboxNotification({
    id,
    request: { authUser: { id: null }, headers: {}, ip: null },
    transport: failing,
    logger,
  })

  assert.equal(result.item.status, 'queued', 'ردیف ناموفق دوباره در صف می‌ماند')
  assert.equal(result.dispatch.retried, 1)

  const row = await readRow(id)
  assert.equal(row.status, 'queued')
  assert.doesNotMatch(row.last_error, new RegExp(RECIPIENT))
  assert.doesNotMatch(row.last_error, new RegExp(TOKEN))
})

test('سیاست دسترسی: این دو مسیر فقط برای admin باز است', () => {
  assert.equal(canAccessAdminRoute({ role: 'admin', method: 'GET', url: '/notifications' }), true)
  assert.equal(
    canAccessAdminRoute({ role: 'admin', method: 'POST', url: '/notifications/:id/retry' }),
    true,
  )
  for (const role of ['moderator', 'finance', 'member']) {
    assert.equal(canAccessAdminRoute({ role, method: 'GET', url: '/notifications' }), false)
    assert.equal(
      canAccessAdminRoute({ role, method: 'POST', url: '/notifications/:id/retry' }),
      false,
    )
  }
})
