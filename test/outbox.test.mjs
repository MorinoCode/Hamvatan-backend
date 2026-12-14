import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { closePool, query } from '../src/db/pool.js'
import { dispatchOutboxBatch } from '../src/lib/outbox.js'

// تست‌های صف اعلان روی دیتابیس واقعی توسعه اجرا می‌شوند؛ هر ردیف با marker
// مخصوص همین اجرا ساخته و در پایان همان اجرا پاک می‌شود (هیچ داده‌ی دیگری دست نمی‌خورد).

const runId = randomUUID()
const TOKEN = '11111111-1111-1111-1111-111111111111'
const logger = { info() {}, warn() {} }
let sequence = 0

async function enqueue({ template = 'request_approved', payload = {} } = {}) {
  // عنوان یکتا تا در تست هم‌زمانی بتوان تشخیص داد هر پیام به کدام ردیف تعلق دارد.
  sequence += 1
  const { rows } = await query(
    `INSERT INTO notification_outbox (request_id, recipient, template, payload)
     VALUES (NULL, $1, $2, $3::jsonb)
     RETURNING id`,
    [
      'advertiser@example.test',
      template,
      JSON.stringify({ marker: runId, title: `کمپین تست ${sequence}`, placement: 'home-hero', publicToken: TOKEN, ...payload }),
    ],
  )
  return String(rows[0].id)
}

async function readOutbox(id) {
  const { rows } = await query('SELECT * FROM notification_outbox WHERE id = $1', [id])
  return rows[0]
}

function recordingTransport(calls, delayMs = 0) {
  return {
    name: 'recording',
    async send(message) {
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs))
      calls.push(message)
    },
  }
}

test.after(async () => {
  await query("DELETE FROM notification_outbox WHERE payload->>'marker' = $1", [runId])
  await closePool()
})

test('a queued row becomes sent with sent_at through the transport', async () => {
  const id = await enqueue()
  const calls = []

  const result = await dispatchOutboxBatch({
    transport: recordingTransport(calls),
    onlyIds: [id],
    maxAttempts: 3,
    retryBaseMs: 0,
    logger,
  })

  assert.deepEqual(result, { claimed: 1, sent: 1, failed: 0, skipped: 0, retried: 0 })
  assert.equal(calls.length, 1)
  assert.match(calls[0].subject, /تأیید شد/)
  assert.match(calls[0].text, /\/advertise\/status\//)
  assert.equal(calls[0].template, 'request_approved')

  const row = await readOutbox(id)
  assert.equal(row.status, 'sent')
  assert.ok(row.sent_at instanceof Date, 'sent_at باید پر شده باشد')
  assert.equal(row.attempts, 1)
  assert.equal(row.last_error, null)
})

test('a permanently failing row keeps retrying and then becomes failed at the retry cap', async () => {
  const id = await enqueue({ template: 'request_rejected', payload: { reason: 'prohibited', note: 'محتوای مجاز نیست' } })
  const transport = {
    name: 'always-failing',
    async send() {
      // خطا عمداً ایمیل و توکن دارد تا ماسک‌شدن ذخیره‌سازی آزموده شود.
      throw new Error(`smtp rejected advertiser@example.test for ${TOKEN}`)
    },
  }

  const first = await dispatchOutboxBatch({ transport, onlyIds: [id], maxAttempts: 2, retryBaseMs: 0, logger })
  assert.deepEqual(first, { claimed: 1, sent: 0, failed: 0, skipped: 0, retried: 1 })

  let row = await readOutbox(id)
  assert.equal(row.status, 'queued')
  assert.equal(row.attempts, 1)
  assert.ok(row.next_attempt_at instanceof Date)
  assert.doesNotMatch(row.last_error, /advertiser@example\.test/)
  assert.doesNotMatch(row.last_error, /11111111-1111/)

  const second = await dispatchOutboxBatch({ transport, onlyIds: [id], maxAttempts: 2, retryBaseMs: 0, logger })
  assert.deepEqual(second, { claimed: 1, sent: 0, failed: 1, skipped: 0, retried: 0 })

  row = await readOutbox(id)
  assert.equal(row.status, 'failed')
  assert.equal(row.attempts, 2)
  assert.equal(row.sent_at, null)
  assert.equal(row.next_attempt_at, null)
  assert.ok(row.last_error)

  // ردیف failed دیگر claim نمی‌شود.
  const third = await dispatchOutboxBatch({ transport, onlyIds: [id], maxAttempts: 2, retryBaseMs: 0, logger })
  assert.equal(third.claimed, 0)
})

test('concurrent dispatchers never send the same row twice', async () => {
  const ids = [await enqueue(), await enqueue(), await enqueue()]
  const calls = []
  const transport = recordingTransport(calls, 40)

  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      dispatchOutboxBatch({ transport, onlyIds: ids, maxAttempts: 3, retryBaseMs: 0, logger }),
    ),
  )

  assert.equal(results.reduce((total, item) => total + item.sent, 0), 3)
  assert.equal(calls.length, 3)
  assert.equal(new Set(calls.map((call) => call.subject)).size, 3)

  const { rows } = await query(
    'SELECT status, attempts FROM notification_outbox WHERE id = ANY($1::bigint[])',
    [ids],
  )
  assert.equal(rows.length, 3)
  for (const row of rows) {
    assert.equal(row.status, 'sent')
    assert.equal(row.attempts, 1, 'هر ردیف فقط یک بار تلاش/ارسال شده است')
  }
})

test('an unknown template is closed as skipped instead of retrying forever', async () => {
  const id = await enqueue({ template: 'template_that_does_not_exist' })
  const calls = []

  const result = await dispatchOutboxBatch({
    transport: recordingTransport(calls),
    onlyIds: [id],
    maxAttempts: 3,
    retryBaseMs: 0,
    logger,
  })

  assert.deepEqual(result, { claimed: 1, sent: 0, failed: 0, skipped: 1, retried: 0 })
  assert.equal(calls.length, 0)

  const row = await readOutbox(id)
  assert.equal(row.status, 'skipped')
  assert.equal(row.last_error, 'unknown_template')
  assert.equal(row.sent_at, null)
})

test('a future next_attempt_at keeps the row out of the current batch', async () => {
  const id = await enqueue()
  await query("UPDATE notification_outbox SET next_attempt_at = now() + interval '1 hour' WHERE id = $1", [id])

  const calls = []
  const result = await dispatchOutboxBatch({
    transport: recordingTransport(calls),
    onlyIds: [id],
    maxAttempts: 3,
    retryBaseMs: 0,
    logger,
  })

  assert.equal(result.claimed, 0)
  assert.equal(calls.length, 0)
})
