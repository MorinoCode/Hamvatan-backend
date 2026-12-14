import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { closePool, query } from '../src/db/pool.js'
import { runAuditRetention, runExpirySweep } from '../src/lib/maintenance.js'

// انقضای آگهی‌ها روی دیتابیس واقعی: یک آگهی کاری و یک آگهی متفرقه‌ی منقضی
// ساخته می‌شود و بعد از sweep باید expired شده باشند.

const runId = randomUUID().slice(0, 8)
const prefix = `test-expiry-${runId}`
const logger = { info() {}, warn() {} }

async function insertExpiredJob() {
  const { rows } = await query(
    `INSERT INTO job_ads
       (slug, company_name, category_id, title, description, employment_type,
        apply_url, status, published_at, expires_at)
     VALUES ($1, 'شرکت تست', (SELECT id FROM job_categories ORDER BY id LIMIT 1),
             'آگهی منقضی تست', 'توضیح تست', 'full_time', 'https://example.test/apply',
             'active', now() - interval '2 days', now() - interval '1 hour')
     RETURNING id`,
    [`${prefix}-job`],
  )
  return rows[0].id
}

async function insertExpiredClassified() {
  const { rows } = await query(
    `INSERT INTO classified_ads
       (slug, category_id, title, description, price_type, contact_email,
        status, published_at, expires_at)
     VALUES ($1, (SELECT id FROM classified_categories ORDER BY id LIMIT 1),
             'آگهی متفرقه منقضی تست', 'توضیح تست', 'free', 'advertiser@example.test',
             'active', now() - interval '2 days', now() - interval '1 hour')
     RETURNING id`,
    [`${prefix}-classified`],
  )
  return rows[0].id
}

test.after(async () => {
  await query('DELETE FROM job_ads WHERE slug = $1', [`${prefix}-job`])
  await query('DELETE FROM classified_ads WHERE slug = $1', [`${prefix}-classified`])
  await query('DELETE FROM admin_audit_log WHERE entity_id LIKE $1', [`audit-retention-${runId}%`])
  await closePool()
})

test('the expiry sweep expires stale rows and reports the counts', async () => {
  const jobId = await insertExpiredJob()
  const classifiedId = await insertExpiredClassified()

  const result = await runExpirySweep({ logger })
  assert.equal(typeof result.expiredJobs, 'number')
  assert.equal(typeof result.expiredClassifieds, 'number')
  assert.ok(result.expiredJobs >= 1, 'حداقل یک آگهی کاری منقضی شده است')
  assert.ok(result.expiredClassifieds >= 1, 'حداقل یک آگهی متفرقه منقضی شده است')

  const jobs = await query('SELECT status FROM job_ads WHERE id = $1', [jobId])
  const classifieds = await query('SELECT status FROM classified_ads WHERE id = $1', [classifiedId])
  assert.equal(jobs.rows[0].status, 'expired')
  assert.equal(classifieds.rows[0].status, 'expired')

  // اجرای دوباره idempotent است: دیگر چیزی برای منقضی‌کردن نمی‌ماند.
  const again = await runExpirySweep({ logger })
  assert.equal(again.expiredJobs, 0)
  assert.equal(again.expiredClassifieds, 0)
})

test('audit retention removes rows outside the retention window and keeps recent ones', async () => {
  const marker = `audit-retention-${runId}`
  const old = await query(
    `INSERT INTO admin_audit_log (action, entity_type, entity_id, created_at)
     VALUES ('test.retention', 'test', $1, now() - interval '400 days')
     RETURNING id`,
    [`${marker}-old`],
  )
  const fresh = await query(
    `INSERT INTO admin_audit_log (action, entity_type, entity_id, created_at)
     VALUES ('test.retention', 'test', $1, now())
     RETURNING id`,
    [`${marker}-fresh`],
  )

  const result = await runAuditRetention({ retainDays: 365, logger })
  assert.equal(result.retainDays, 365)
  assert.ok(result.removed >= 1, 'حداقل ردیف قدیمی حذف شده است')

  const remaining = await query('SELECT id FROM admin_audit_log WHERE entity_id LIKE $1', [`${marker}%`])
  const ids = remaining.rows.map((row) => String(row.id))
  assert.ok(!ids.includes(String(old.rows[0].id)), 'ردیف قدیمی حذف شد')
  assert.ok(ids.includes(String(fresh.rows[0].id)), 'ردیف تازه نگه داشته شد')
})

test('audit retention refuses a window shorter than one day', async () => {
  await assert.rejects(() => runAuditRetention({ retainDays: 0, logger }))
})
