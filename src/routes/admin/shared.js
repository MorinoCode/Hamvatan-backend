import { query } from '../../db/pool.js'
import { enqueuePushEvent } from '../../lib/pushEvents.js'

export * from './validators.js'
export * from './adHelpers.js'

// یک صفحه‌ی keyset: یک ردیف بیشتر از limit خوانده می‌شود تا وجود صفحه بعد
// بدون COUNT(*) معلوم شود؛ nextCursor فقط وقتی صفحه بعدی دارد برمی‌گردد.
/* c8 ignore next */
export function cursorPage(rows, { limit, map = (row) => row, cursorOf }) {
  const hasMore = rows.length > limit
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  return {
    items: page.map(map),
    limit,
    hasMore,
    nextCursor: hasMore && last ? cursorOf(last) : null,
  }
}

export async function enqueueNotification(client, { requestId, recipient, template, payload }) {
  await client.query(
    `INSERT INTO notification_outbox (request_id, recipient, template, payload)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [requestId, recipient, template, JSON.stringify(payload)],
  )
}

export const NEWS_HAS_SWEDISH = `(nullif(btrim(a.title_sv), '') IS NOT NULL
  AND nullif(btrim(a.excerpt_sv), '') IS NOT NULL
  AND nullif(btrim(a.body_sv), '') IS NOT NULL)`

export async function safeEnqueuePush(request, event) {
  try {
    return await enqueuePushEvent({ query }, event)
  } catch (err) {
    request?.log?.warn?.(
      { err, entityType: event.entityType, entityId: event.entityId },
      'push_enqueue_failed',
    )
    return null
  }
}
