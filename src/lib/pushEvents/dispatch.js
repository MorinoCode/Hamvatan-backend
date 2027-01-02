import { randomUUID } from 'node:crypto'
import { config } from '../../config.js'
import { query, withTransaction } from '../../db/pool.js'
import { createPushTransport } from '../pushTransport.js'
import { findMatchingSubscriptions } from './matching.js'

const MAX_RETRIES_DEACTIVATE = 5
const WORKER_LEASE_SECONDS = 300
const MAX_EVENT_ATTEMPTS = 5

function getConfiguredPlatforms(transport) {
  if (typeof transport?.enabledPlatforms === 'function') {
    return transport.enabledPlatforms()
  }
  return ['web', 'android', 'ios']
}

async function recordDeliveries(eventId, { sentIds, failedIds, deactivatedIds, lastError }) {
  const sent = [...new Set(sentIds)]
  const failed = [...new Set(failedIds)]
  const deactivated = [...new Set(deactivatedIds)]

  return withTransaction(async (client) => {
    let insertedSent = 0
    let insertedDeactivated = 0
    let insertedFailed = 0

    if (sent.length > 0) {
      const { rows: insertedRows } = await client.query(
        `INSERT INTO push_delivery_receipts (event_id, subscription_id, status)
         SELECT $1, sub_id, 'sent'
           FROM unnest($2::bigint[]) AS sub_id
         ON CONFLICT DO NOTHING
         RETURNING subscription_id`,
        [eventId, sent],
      )
      insertedSent = insertedRows.length
      if (insertedSent > 0) {
        await client.query(
          `UPDATE push_subscriptions
              SET fail_count = 0, last_error = NULL, updated_at = now()
            WHERE id = ANY($1::bigint[]) AND fail_count > 0`,
          [insertedRows.map((row) => row.subscription_id)],
        )
      }
    }

    if (deactivated.length > 0) {
      const { rows: insertedRows } = await client.query(
        `INSERT INTO push_delivery_receipts (event_id, subscription_id, status)
         SELECT $1, sub_id, 'deactivated'
           FROM unnest($2::bigint[]) AS sub_id
         ON CONFLICT DO NOTHING
         RETURNING subscription_id`,
        [eventId, deactivated],
      )
      insertedDeactivated = insertedRows.length
      if (insertedDeactivated > 0) {
        await client.query(
          `UPDATE push_subscriptions
              SET is_active = false,
                  fail_count = fail_count + 1,
                  last_error = $2,
                  updated_at = now()
            WHERE id = ANY($1::bigint[])`,
          [insertedRows.map((row) => row.subscription_id), lastError ?? 'unregistered'],
        )
      }
    }

    if (failed.length > 0) {
      const { rows: insertedRows } = await client.query(
        `INSERT INTO push_delivery_receipts (event_id, subscription_id, status)
         SELECT $1, sub_id, 'failed'
           FROM unnest($2::bigint[]) AS sub_id
         ON CONFLICT DO NOTHING
         RETURNING subscription_id`,
        [eventId, failed],
      )
      insertedFailed = insertedRows.length
      if (insertedFailed > 0) {
        await client.query(
          `UPDATE push_subscriptions
              SET fail_count = fail_count + 1,
                  is_active = CASE WHEN fail_count + 1 >= $3 THEN false ELSE is_active END,
                  last_error = $2,
                  updated_at = now()
            WHERE id = ANY($1::bigint[])`,
          [insertedRows.map((row) => row.subscription_id), lastError ?? 'delivery_failed', MAX_RETRIES_DEACTIVATE],
        )
      }
    }

    const totalAttempted = insertedSent + insertedFailed + insertedDeactivated
    const totalFailed = insertedFailed + insertedDeactivated
    if (totalAttempted > 0) {
      await client.query(
        `UPDATE push_events
            SET target_count = target_count + $2,
                sent_count = sent_count + $3,
                failed_count = failed_count + $4,
                last_error = coalesce($5, last_error),
                updated_at = now()
          WHERE id = $1`,
        [eventId, totalAttempted, insertedSent, totalFailed, lastError],
      )
    }
    return totalAttempted
  })
}

export async function dispatchPushEventsBatch({
  transport = createPushTransport(),
  batchSize = config.push.batchSize,
  maxBatches = Infinity,
  logger = console,
} = {}) {
  const workerId = randomUUID()
  const enabledPlatforms = getConfiguredPlatforms(transport)
  const { rows: claimedEvents } = await withTransaction(async (client) => {
    return client.query(
      `WITH next_events AS (
         SELECT id FROM push_events
          WHERE status IN ('queued', 'processing')
            AND (locked_until IS NULL OR locked_until < now())
            AND (next_retry_at IS NULL OR next_retry_at <= now())
          ORDER BY created_at ASC, id ASC
          LIMIT 5
          FOR UPDATE SKIP LOCKED
       )
       UPDATE push_events e
          SET status = 'processing',
              locked_by = $1,
              locked_until = now() + ($2 * interval '1 second'),
              updated_at = now()
         FROM next_events
        WHERE e.id = next_events.id
       RETURNING e.*`,
      [workerId, WORKER_LEASE_SECONDS],
    )
  })

  let eventsProcessed = 0
  let totalSent = 0
  let totalFailed = 0
  let totalDeactivated = 0

  for (const event of claimedEvents) {
    eventsProcessed += 1
    let done = false
    let batchesRun = 0

    try {
      while (!done) {
        if (batchesRun >= maxBatches) {
          await query(
            `UPDATE push_events
                SET status = 'queued',
                    locked_by = NULL,
                    locked_until = NULL,
                    updated_at = now()
              WHERE id = $1 AND locked_by = $2`,
            [event.id, workerId],
          )
          break
        }
        batchesRun += 1
        const deliveries = await findMatchingSubscriptions(event, {
          limit: batchSize,
          platforms: enabledPlatforms,
        })
        if (!deliveries.length) {
          await query(
            `UPDATE push_events
                SET status = 'completed',
                    completed_at = now(),
                    locked_by = NULL,
                    locked_until = NULL,
                    updated_at = now()
              WHERE id = $1 AND locked_by = $2`,
            [event.id, workerId],
          )
          done = true
          break
        }

        const result = await transport.sendBatch(deliveries, {
          title: event.title,
          body: event.body,
          targetUrl: event.target_url,
          channel: event.channel,
          imageUrl: event.image_url,
          entityType: event.entity_type,
          entityId: event.entity_id ? String(event.entity_id) : null,
        })

        const recorded = await recordDeliveries(event.id, result)
        totalSent += result.sentIds.length
        totalFailed += result.failedIds.length
        totalDeactivated += result.deactivatedIds.length

        if (deliveries.length < batchSize || recorded === 0) {
          await query(
            `UPDATE push_events
                SET status = 'completed',
                    completed_at = now(),
                    locked_by = NULL,
                    locked_until = NULL,
                    updated_at = now()
              WHERE id = $1 AND locked_by = $2`,
            [event.id, workerId],
          )
          done = true
        } else {
          await query(
            `UPDATE push_events
                SET locked_until = now() + ($2 * interval '1 second'),
                    updated_at = now()
              WHERE id = $1 AND locked_by = $3`,
            [event.id, WORKER_LEASE_SECONDS, workerId],
          )
        }
      }
    } catch (err) {
      const nextAttempt = Number(event.attempt_count ?? 0) + 1
      const terminal = nextAttempt >= MAX_EVENT_ATTEMPTS
      const backoffSeconds = Math.min(3600, 30 * 2 ** Math.min(6, nextAttempt - 1))
      await query(
        `UPDATE push_events
            SET status = CASE WHEN $4::boolean THEN 'failed' ELSE 'queued' END,
                attempt_count = $5,
                next_retry_at = CASE WHEN $4::boolean THEN NULL ELSE now() + ($6 * interval '1 second') END,
                locked_by = NULL,
                locked_until = NULL,
                last_error = $2,
                updated_at = now()
          WHERE id = $1 AND locked_by = $3`,
        [
          event.id,
          String(err?.message ?? 'dispatch_failed').slice(0, 300),
          workerId,
          terminal,
          nextAttempt,
          backoffSeconds,
        ],
      ).catch(() => {})
      logger.warn?.({ eventId: String(event.id), err }, 'push event dispatch failed')
      continue
    }

    logger.info?.({ eventId: String(event.id), channel: event.channel }, 'push event dispatched')
  }

  return { eventsProcessed, totalSent, totalFailed, totalDeactivated }
}
