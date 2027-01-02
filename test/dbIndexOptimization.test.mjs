import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { closePool, query, withTransaction } from '../src/db/pool.js'

after(async () => {
  await closePool()
})

test('migration 060 removes exact duplicate indexes and creates valid FK/keyset/covering indexes', async () => {
  // هیچ دو ایندکسی نباید دقیقاً روی همان جدول، کلیدها و شرط WHERE یکسان داشته باشند.
  const { rows: dupes } = await query(`
    SELECT c.relname AS table_name,
           array_agg(ic.relname ORDER BY ic.relname) AS index_names
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indrelid
      JOIN pg_class ic ON ic.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname NOT LIKE 'ad_impressions_%'
       AND c.relname NOT LIKE 'ad_clicks_%'
     GROUP BY c.relname, i.indkey, i.indclass, i.indoption,
              pg_get_expr(i.indexprs, i.indrelid),
              pg_get_expr(i.indpred, i.indrelid)
    HAVING count(*) > 1
  `)
  assert.deepEqual(dupes, [], `Duplicate indexes found: ${JSON.stringify(dupes)}`)

  // ایندکس‌های کلیدی جدید باید ساخته شده و معتبر باشند.
  const required = [
    'idx_two_factor_challenges_user',
    'idx_push_delivery_receipts_subscription',
    'idx_notification_outbox_request',
    'idx_ad_waitlist_placement_waiting',
    'idx_news_published_keyset',
    'idx_jobs_location_category_active',
    'idx_jobs_active_expires',
    'idx_classifieds_active_expires',
    'idx_classified_images_cover',
    'idx_companies_published_keyset',
    'idx_push_events_recent',
    'idx_admin_audit_created_id',
  ]
  const { rows: found } = await query(
    `SELECT ic.relname AS name, i.indisvalid
       FROM pg_index i
       JOIN pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = ic.relnamespace
      WHERE n.nspname = 'public' AND ic.relname = ANY($1::text[])`,
    [required],
  )
  const foundMap = new Map(found.map((r) => [r.name, r.indisvalid]))
  for (const name of required) {
    assert.equal(foundMap.get(name), true, `Expected valid index ${name}`)
  }
})

test('EXPLAIN confirms PostgreSQL uses new covering, keyset, and expiration indexes', async () => {
  await withTransaction(async (client) => {
    // روی جدول‌های کوچک تست، enable_seqscan = off فقط در همین تراکنش بررسی می‌کند
    // که ساختار و expression ایندکس دقیقاً با کوئری‌های واقعی هم‌خوان است.
    await client.query('SET LOCAL enable_seqscan = off')

    const collectIndexes = (plan, out = []) => {
      if (!plan) return out
      if (plan['Index Name']) out.push({ node: plan['Node Type'], index: plan['Index Name'] })
      for (const child of plan.Plans ?? []) collectIndexes(child, out)
      return out
    }

    // 1) Covering index-only scan on classified_ad_images
    const imgExplain = await client.query(`
      EXPLAIN (FORMAT JSON)
      SELECT url, width, height
        FROM classified_ad_images
       WHERE ad_id = 1
       ORDER BY sort_order, id
       LIMIT 1
    `)
    const imgUses = collectIndexes(imgExplain.rows[0]['QUERY PLAN'][0].Plan)
    assert.ok(
      imgUses.some((u) => u.index === 'idx_classified_images_cover'),
      `Expected idx_classified_images_cover, got ${JSON.stringify(imgUses)}`,
    )

    // 2) Exact expression-keyset scan on published businesses (no sort)
    const bizExplain = await client.query(`
      EXPLAIN (FORMAT JSON)
      SELECT id, slug, name
        FROM companies
       WHERE is_published
       ORDER BY CASE WHEN is_verified THEN 1 ELSE 0 END DESC,
                coalesce(published_at, '-infinity'::timestamptz) DESC,
                id DESC
       LIMIT 20
    `)
    const bizUses = collectIndexes(bizExplain.rows[0]['QUERY PLAN'][0].Plan)
    assert.ok(
      bizUses.some((u) => u.index === 'idx_companies_published_keyset'),
      `Expected idx_companies_published_keyset, got ${JSON.stringify(bizUses)}`,
    )

    // 3) Expiration cron partial index on job_ads
    const expExplain = await client.query(`
      EXPLAIN (FORMAT JSON)
      SELECT id
        FROM job_ads
       WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= now()
       ORDER BY expires_at ASC
       LIMIT 50
    `)
    const expUses = collectIndexes(expExplain.rows[0]['QUERY PLAN'][0].Plan)
    assert.ok(
      expUses.some((u) => u.index === 'idx_jobs_active_expires'),
      `Expected idx_jobs_active_expires, got ${JSON.stringify(expUses)}`,
    )
  })
})
