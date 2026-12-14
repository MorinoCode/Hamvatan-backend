import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { canAccessAdminRoute } from '../src/lib/adminPolicy.js'
import {
  listSearchGaps,
  normalizeSearchTerm,
  purgeSearchStats,
  recordSearchQuery,
} from '../src/lib/searchStats.js'

// سنجش کیفیت جست‌وجو: ثبت «بینتیجه»ها، تجمیع روزانه، گزارش شکاف‌ها و
// ستون tsvector کسب‌وکارها. همهٔ ردیف‌ها marker مخصوص همین اجرا دارند و در
// پایان پاک می‌شوند تا دادهٔ توسعه آلوده نشود.

const runId = randomUUID().slice(0, 8)
const TOKEN = `gap${runId}`
const PREFIX = `searchstats-${runId}`
const logger = { info() {}, warn() {} }

let app
let jobCategory
let businessCategory

async function waitForValue(sql, params, attempts = 60) {
  for (let index = 0; index < attempts; index += 1) {
    const { rows } = await query(sql, params)
    if (rows[0] && Number(rows[0].searches) > 0) return rows[0]
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('search stats row did not appear')
}

test.before(async () => {
  app = await buildApp({ logger: false })

  const { rows: jobRows } = await query(
    'INSERT INTO job_categories (slug, name_fa) VALUES ($1, $2) RETURNING id',
    [PREFIX, `دستهٔ جست‌وجو ${runId}`],
  )
  jobCategory = jobRows[0].id

  const { rows: bizRows } = await query(
    'INSERT INTO business_categories (slug, name_fa) VALUES ($1, $2) RETURNING id',
    [PREFIX, `دستهٔ کسب‌وکار ${runId}`],
  )
  businessCategory = bizRows[0].id

  for (const [slug, title] of [
    [`${PREFIX}-one`, `${TOKEN} alpha`],
    [`${PREFIX}-two`, `${TOKEN} beta`],
  ]) {
    await query(
      `INSERT INTO job_ads
         (slug, company_name, category_id, title, description, employment_type,
          apply_url, status, published_at)
       VALUES ($1, 'شرکت آزمون آمار', $2, $3, 'متن آزمایشی', 'full_time',
               'https://example.test/apply', 'active', '2024-01-01T00:00:00Z')`,
      [slug, jobCategory, title],
    )
  }
})

test.after(async () => {
  await query('DELETE FROM job_ads WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM job_categories WHERE slug = $1', [PREFIX])
  await query('DELETE FROM business_categories WHERE slug = $1', [PREFIX])
  await query('DELETE FROM companies WHERE slug LIKE $1', [`${PREFIX}%`])
  await query('DELETE FROM search_stats_daily WHERE term LIKE $1', [`%${runId.toLowerCase()}%`])
  await query("DELETE FROM search_stats_daily WHERE term = 'purge-test-term'")
  await app?.close()
  await closePool()
})

test('عبارت جست‌وجو نرمال و در یک ردیف روزانه تجمیع می‌شود', async () => {
  const term = `  Normalized   ${TOKEN} `

  assert.equal(normalizeSearchTerm(term), `normalized ${TOKEN}`)
  assert.equal(await recordSearchQuery({ scope: 'news', term, category: null, zero: false, logger }), true)
  assert.equal(await recordSearchQuery({ scope: 'news', term, category: null, zero: true, logger }), true)

  const { rows } = await query(
    'SELECT searches, zero_results FROM search_stats_daily WHERE scope = $1 AND term = $2',
    ['news', `normalized ${TOKEN}`],
  )
  assert.equal(rows.length, 1, 'همان عبارت باید یک ردیف باشد، نه دو')
  assert.equal(rows[0].searches, 2)
  assert.equal(rows[0].zero_results, 1)
})

test('عبارت نامعتبر/دامنهٔ ناشناخته بی‌صدا رد می‌شود و صفحهٔ عمومی را نمی‌شکند', async () => {
  assert.equal(await recordSearchQuery({ scope: 'unknown', term: TOKEN, zero: true, logger }), false)
  assert.equal(await recordSearchQuery({ scope: 'news', term: 'x', zero: true, logger }), false)

  const response = await app.inject({ method: 'GET', url: `/api/news?q=${TOKEN}` })
  assert.equal(response.statusCode, 200, response.body)
})

test('مسیر عمومی جست‌وجوی بینتیجه را ثبت می‌کند (فقط صفحهٔ اول)', async () => {
  const missTerm = `${TOKEN}nothing`
  const response = await app.inject({ method: 'GET', url: `/api/news?q=${missTerm}` })
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.json().items.length, 0)

  const row = await waitForValue(
    `SELECT searches, zero_results FROM search_stats_daily
      WHERE scope = 'news' AND term = $1`,
    [missTerm],
  )
  assert.equal(row.searches, 1)
  assert.equal(row.zero_results, 1)

  // صفحهٔ دوم همان جست‌وجو نباید شمارنده را بالا ببرد: دو آگهی کاری داریم و
  // cursor از صفحهٔ اول می‌آید.
  const first = await app.inject({
    method: 'GET',
    url: `/api/jobs?q=${TOKEN}&limit=1`,
  })
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.json().hasMore, true)

  const second = await app.inject({
    method: 'GET',
    url: `/api/jobs?q=${TOKEN}&limit=1&cursor=${encodeURIComponent(first.json().nextCursor)}`,
  })
  assert.equal(second.statusCode, 200, second.body)

  const jobRow = await waitForValue(
    `SELECT searches, zero_results FROM search_stats_daily
      WHERE scope = 'jobs' AND term = $1`,
    [TOKEN],
  )
  assert.equal(jobRow.searches, 1, 'ورق زدن نتیجه جست‌وجوی تازه نیست')
  assert.equal(jobRow.zero_results, 0)
})

test('گزارش شکاف‌ها فقط عبارت‌های بینتیجه را با نسبت صفر می‌دهد', async () => {
  const report = await listSearchGaps({ days: 7, scope: 'news', limit: 10 })
  assert.equal(report.scope, 'news')
  assert.equal(report.days, 7)
  assert.ok(report.totals.searches > 0)
  assert.ok(report.totals.zeroResults > 0)
  assert.ok(report.totals.zeroRate > 0 && report.totals.zeroRate <= 1)

  const misses = report.items.filter((item) => item.term.includes(runId))
  assert.ok(misses.length > 0, 'عبارت بینتیجهٔ همین اجرا باید در گزارش باشد')
  for (const item of misses) assert.ok(item.zeroResults > 0, 'عبارت بی‌صفر نباید بیاید')
  assert.equal(misses[0].scope, 'news')
  assert.equal(misses[0].category, null, 'بدون فیلتر دسته، category تهی است')

  const jobsOnly = await listSearchGaps({ days: 7, scope: 'jobs', limit: 10 })
  assert.ok(jobsOnly.items.every((item) => item.scope === 'jobs'))
})

test('ستون tsvector کسب‌وکارها پیشوند واژه در متن معرفی را می‌گیرد', async () => {
  const slug = `${PREFIX}-vector`
  await query(
    `INSERT INTO companies
       (slug, name, tagline, description, category_id, is_published, published_at)
     VALUES ($1, 'Testbutik AB', 'خدمات', $2, $3, true, '2024-02-01T00:00:00Z')`,
    [slug, `vi erbjuder ${TOKEN}städning`, businessCategory],
  )

  const { rows } = await query(
    'SELECT id FROM published_businesses WHERE slug = $1 AND search_vector @@ to_tsquery($2, $3)',
    [slug, 'simple', `${TOKEN}städning:*`],
  )
  assert.equal(rows.length, 1, 'پیشوند واژه در متن معرفی باید در search_vector باشد')

  const response = await app.inject({
    method: 'GET',
    url: `/api/businesses?q=${TOKEN}städ`,
  })
  assert.equal(response.statusCode, 200, response.body)
  assert.ok(
    response.json().items.some((item) => item.slug === slug),
    'جست‌وجوی پیشوندی باید همان کسب‌وکار را برگرداند',
  )
})

test('مسیر گزارش شکاف‌ها فقط برای admin باز است', () => {
  assert.equal(canAccessAdminRoute({ role: 'admin', method: 'GET', url: '/search-gaps' }), true)
  assert.equal(canAccessAdminRoute({ role: 'moderator', method: 'GET', url: '/search-gaps' }), false)
  assert.equal(canAccessAdminRoute({ role: 'finance', method: 'GET', url: '/search-gaps' }), false)
})

test('نگه‌داشت آمار، ردیف‌های قدیمی‌تر از بازه را پاک می‌کند', async () => {
  await query(
    `INSERT INTO search_stats_daily (day, scope, category, term, searches, zero_results)
     VALUES (current_date - 200, 'news', '', 'purge-test-term', 1, 1)`,
  )
  const result = await purgeSearchStats({ days: 90, logger })
  assert.ok(result.deleted >= 1)

  const { rows } = await query(
    "SELECT day FROM search_stats_daily WHERE term = 'purge-test-term'",
  )
  assert.equal(rows.length, 0)
})
