import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// آگهی منقضی نباید ۴۰۴ خالی بدهد: صفحهٔ جزئیات ۴۱۰ با عنوان/دسته برمی‌گرداند
// و endpoint مشابه‌ها برای همان آگهی منقضی، آگهی‌های زندهٔ همان دسته را می‌دهد.
// آگهی rejected/paused همچنان ۴۰۴ می‌ماند و در مشابه‌ها هم دیده نمی‌شود.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const EMAIL = `expired-${runId}@example.test`

let app
const created = { job: [], classified: [] }

async function api(url) {
  const response = await app.inject({
    method: 'GET',
    url: `/api${url}`,
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.111',
  })
  let body = null
  try {
    body = response.json()
  } catch {
    body = null
  }
  return { status: response.statusCode, body, headers: response.headers }
}

async function insertJob({
  slug,
  status,
  expired,
  title = 'آگهی کاری آزمون',
  // `publishedAgo` فقط برای قطعی‌کردن ترتیب «مشابه‌ها» است (حداکثر ۴ مورد
  // تازه‌تر از همان دسته). پیش‌فرض همان ۲ روز قبل است؛ آگهی زندهٔ آزمون را با
  // «همین حالا» می‌سازیم تا مستقل از دادهٔ موجود دیتابیس توسعه، در آن ۴ مورد باشد.
  publishedAgo = "interval '2 days'",
}) {
  const { rows } = await query(
    `INSERT INTO job_ads
       (slug, category_id, title, description, employment_type, company_name,
        contact_email, status, published_at, expires_at)
     VALUES ($1, (SELECT id FROM job_categories WHERE slug = 'it'),
             $2, 'توضیحات آزمون انقضای آگهی کاری', 'full_time', 'Expiry Test AB',
             $3, $4, now() - ${publishedAgo},
             CASE WHEN $5::boolean THEN now() - interval '1 hour' ELSE now() + interval '7 days' END)
     RETURNING id`,
    [slug, title, EMAIL, status, expired],
  )
  created.job.push(rows[0].id)
  return rows[0].id
}

async function insertClassified({ slug, status, expired, title = 'آگهی متفرقه آزمون' }) {
  const { rows } = await query(
    `INSERT INTO classified_ads
       (slug, category_id, title, description, price_type, contact_email,
        status, published_at, expires_at)
     VALUES ($1, (SELECT id FROM classified_categories WHERE slug = 'housing'),
             $2, 'توضیحات آزمون انقضای آگهی متفرقه', 'free', $3, $4,
             now() - interval '2 days',
             CASE WHEN $5::boolean THEN now() - interval '1 hour' ELSE now() + interval '7 days' END)
     RETURNING id`,
    [slug, title, EMAIL, status, expired],
  )
  created.classified.push(rows[0].id)
  return rows[0].id
}

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await query('DELETE FROM job_ads WHERE contact_email = $1', [EMAIL])
  await query('DELETE FROM classified_ads WHERE contact_email = $1', [EMAIL])
  await app.close()
  await closePool()
})

test('an expired job returns 410 with public details and live same-category ads', async () => {
  const slug = `expired-job-${runId}`
  await insertJob({ slug, status: 'expired', expired: true, title: 'کارمند فروش منقضی' })
  const similarSlug = `live-job-${runId}`
  await insertJob({
    slug: similarSlug,
    status: 'active',
    expired: false,
    title: 'کارمند فروش تازه',
    publishedAgo: "interval '0 seconds'",
  })

  const gone = await api(`/jobs/${slug}`)
  assert.equal(gone.status, 410)
  assert.equal(gone.body.code, 'listing_expired')
  assert.equal(gone.body.details.kind, 'job')
  assert.equal(gone.body.details.title, 'کارمند فروش منقضی')
  assert.equal(gone.body.details.category, 'it')
  assert.ok(gone.body.details.expiredAt, 'زمان انقضا برای نمایش در صفحه می‌آید')
  // اطلاعات تماس هرگز در پاسخ ۴۱۰ نمی‌آید.
  assert.equal(gone.body.details.contactEmail, undefined)

  const similar = await api(`/jobs/${slug}/similar`)
  assert.equal(similar.status, 200)
  assert.ok(
    similar.body.items.some((item) => item.slug === similarSlug),
    'آگهی زندهٔ همان دسته پیشنهاد می‌شود',
  )
  assert.ok(similar.body.items.every((item) => item.slug !== slug))

  const live = await api(`/jobs/${similarSlug}`)
  assert.equal(live.status, 200)
})

test('a job past expires_at is 410 even before the expire cleanup job runs', async () => {
  const slug = `date-expired-job-${runId}`
  // وضعیت همچنان active است ولی expires_at گذشته؛ ویو آن را نمی‌آورد.
  await insertJob({ slug, status: 'active', expired: true })

  const gone = await api(`/jobs/${slug}`)
  assert.equal(gone.status, 410)
  assert.equal(gone.body.code, 'listing_expired')
})

test('expired classified is 410 with similar ads; rejected stays 404', async () => {
  const slug = `expired-classified-${runId}`
  await insertClassified({ slug, status: 'expired', expired: true, title: 'آپارتمان منقضی' })
  const similarSlug = `live-classified-${runId}`
  await insertClassified({
    slug: similarSlug,
    status: 'active',
    expired: false,
    title: 'آپارتمان تازه',
  })
  const rejectedSlug = `rejected-classified-${runId}`
  await insertClassified({
    slug: rejectedSlug,
    status: 'rejected',
    expired: false,
    title: 'آپارتمان ردشده',
  })

  const gone = await api(`/classifieds/${slug}`)
  assert.equal(gone.status, 410)
  assert.equal(gone.body.code, 'listing_expired')
  assert.equal(gone.body.details.kind, 'classified')
  assert.equal(gone.body.details.category, 'housing')

  const similar = await api(`/classifieds/${slug}/similar`)
  assert.equal(similar.status, 200)
  assert.ok(similar.body.items.some((item) => item.slug === similarSlug))

  // آگهی ردشده محتوای «منقضی» نیست؛ نه ۴۱۰ می‌گیرد نه در مشابه‌ها پایه می‌شود.
  const rejected = await api(`/classifieds/${rejectedSlug}`)
  assert.equal(rejected.status, 404)
  const rejectedSimilar = await api(`/classifieds/${rejectedSlug}/similar`)
  assert.equal(rejectedSimilar.status, 404)
})
