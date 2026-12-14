import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { loadKnowledge, resolveLinks } from '../src/lib/chatbot/knowledge.js'
import { loadManagedRow, managedListingResponse } from '../src/lib/listingManagement.js'
import { toAdminNotification } from '../src/lib/outboxAdmin.js'
import { runSavedSearchAlerts } from '../src/lib/savedAlerts.js'

// قرارداد بارگذار دانش، بازتاب صف آگهی، اعلان‌های ذخیره‌شده با فیلتر خالی و
// مسیرهای عمومی businesses/content-reports با ورودی حداقلی.

let app
const runId = randomUUID().slice(0, 8)
const quiet = { info() {}, warn() {}, error() {} }

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await app.close()
  await closePool()
})

test('knowledge loader rejects a file with no entries and tolerates missing arrays', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'knowledge-'))
  const real = JSON.parse(await readFile(new URL('../data/chatbot-knowledge.json', import.meta.url), 'utf8'))

  const empty = path.join(dir, 'empty.json')
  // فایل بدون کلید entries هم همان خطای «هیچ مدخلی» را می‌دهد.
  await writeFile(empty, JSON.stringify({ defaults: real.defaults }))
  assert.throws(() => loadKnowledge(empty), /هیچ مدخلی/)

  const lean = path.join(dir, 'lean.json')
  await writeFile(
    lean,
    JSON.stringify({
      defaults: { ...real.defaults, suggestions: undefined },
      entries: [{ ...real.entries[0], links: undefined }],
      updatedAt: 42,
    }),
  )
  const loaded = loadKnowledge(lean)
  assert.equal(loaded.updatedAt, '')
  assert.deepEqual(loaded.suggestionIds, [])
  assert.deepEqual(resolveLinks(loaded.entries[0], 'fa'), [])
})

test('managed listing helpers reject unknown kinds and unknown employment codes', async () => {
  await assert.rejects(loadManagedRow('bogus', 'token'), /نوع آگهی پشتیبانی/)
  const response = managedListingResponse(
    { id: 5, title: 't', status: 'active', employment_type: 'other' },
    'job',
  )
  assert.equal(response.content.employmentType, 'other')
})

test('admin notifications default a missing attempt counter', () => {
  const item = toAdminNotification({
    id: 1,
    recipient: 'a@example.test',
    template: 'saved_alert',
    status: 'queued',
    attempts: null,
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-01T00:00:00Z'),
  })
  assert.equal(item.attempts, 0)
})

test('saved search alerts handle an alert with no category or query', async () => {
  const email = `residual-${runId}@example.test`
  // دستهٔ تهی یعنی «همهٔ دسته‌ها» و عبارت جست‌وجو فقط با طول معتبر ذخیره می‌شود.
  await query(
    `INSERT INTO saved_search_alerts (email, kind, category_slug, q, public_token)
     VALUES ($1, 'job', '', 'ab', $2)`,
    [email, randomUUID()],
  )
  await query(
    `INSERT INTO saved_search_alerts (email, kind, category_slug, q, public_token)
     VALUES ($1, 'classified', 'other', NULL, $2)`,
    [email, randomUUID()],
  )
  try {
    const stats = await runSavedSearchAlerts({ logger: quiet, now: new Date() })
    assert.ok(stats.checked >= 2)
  } finally {
    await query('DELETE FROM saved_search_alerts WHERE email = $1', [email])
  }
})

test('public businesses list can include a total without filters', async () => {
  const response = await app.inject({ method: 'GET', url: '/api/businesses?includeTotal=1' })
  assert.equal(response.statusCode, 200)
  assert.equal(typeof response.json().total, 'number')
})

test('a minimal public content report is accepted', async () => {
  const { rows: categories } = await query('SELECT id FROM news_categories ORDER BY id LIMIT 1')
  const { rows } = await query(
    `INSERT INTO news_articles (slug, category_id, title, body, status, published_at)
     VALUES ($1, $2, 'خبر آزمون', '', 'published', now())
     RETURNING id`,
    [`residual-${runId}`, categories[0].id],
  )

  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/reports',
      headers: { origin: 'http://localhost:5173' },
      payload: {
        targetType: 'news',
        targetId: String(rows[0].id),
        reason: 'spam',
        details: null,
        reporterEmail: null,
      },
    })
    assert.equal(response.statusCode, 201)
  } finally {
    await query('DELETE FROM content_reports WHERE target_slug = $1', [`residual-${runId}`])
    await query('DELETE FROM news_articles WHERE slug = $1', [`residual-${runId}`])
  }
})
