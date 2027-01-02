import { config } from '../config.js'
import { withTransaction } from '../db/pool.js'
import { SENSITIVE_TEMPLATES, renderNotification } from './outboxTemplates.js'

export { SENSITIVE_TEMPLATES, renderNotification }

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

  if (result.claimed > 0) logger.info?.({ ...result }, 'outbox dispatch batch finished')

  return result
}
