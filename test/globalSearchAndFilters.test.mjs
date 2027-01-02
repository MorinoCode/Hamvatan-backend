import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { buildApp } from '../src/app.js'
import { query } from '../src/db/pool.js'

let app
const tag = `phase3-${Date.now()}`
let jobCategoryId
let classifiedCategoryId
const createdJobIds = []
const createdClassifiedIds = []

before(async () => {
  app = await buildApp()
  const { rows: jc } = await query('SELECT id FROM job_categories WHERE is_active LIMIT 1')
  const { rows: cc } = await query('SELECT id FROM classified_categories WHERE is_active LIMIT 1')
  jobCategoryId = jc[0].id
  classifiedCategoryId = cc[0].id

  const { rows: j1 } = await query(
    `INSERT INTO job_ads (slug, category_id, title, description, employment_type, is_remote, company_name, contact_email, status, published_at)
     VALUES ($1, $2, $3, 'توضیحات کامل آگهی کاری تستی برای جست‌وجو', 'part_time', true, 'شرکت ریموت', 'jobs@example.test', 'active', now() - interval '1 hour')
     RETURNING id`,
    [`${tag}-job-remote`, jobCategoryId, `برنامه‌نویس ${tag} دورکار`],
  )
  createdJobIds.push(j1[0].id)

  const { rows: j2 } = await query(
    `INSERT INTO job_ads (slug, category_id, title, description, employment_type, is_remote, company_name, contact_email, status, published_at)
     VALUES ($1, $2, $3, 'توضیحات کامل آگهی کاری حضوری تمام‌وقت', 'full_time', false, 'شرکت حضوری', 'jobs@example.test', 'active', now() - interval '2 hours')
     RETURNING id`,
    [`${tag}-job-onsite`, jobCategoryId, `مدیر ${tag} حضوری`],
  )
  createdJobIds.push(j2[0].id)

  const { rows: c1 } = await query(
    `INSERT INTO classified_ads (slug, category_id, title, description, price_type, price_amount, currency, contact_email, status, published_at)
     VALUES ($1, $2, $3, 'توضیحات کامل آگهی متفرقه ارزان‌تر', 'fixed', 500, 'SEK', 'ads@example.test', 'active', now() - interval '1 hour')
     RETURNING id`,
    [`${tag}-cls-cheap`, classifiedCategoryId, `دوچرخه ${tag} ارزان`],
  )
  createdClassifiedIds.push(c1[0].id)

  const { rows: c2 } = await query(
    `INSERT INTO classified_ads (slug, category_id, title, description, price_type, price_amount, currency, contact_email, status, published_at)
     VALUES ($1, $2, $3, 'توضیحات کامل آگهی متفرقه گران‌تر', 'fixed', 2500, 'SEK', 'ads@example.test', 'active', now() - interval '2 hours')
     RETURNING id`,
    [`${tag}-cls-expensive`, classifiedCategoryId, `دوچرخه ${tag} حرفه‌ای`],
  )
  createdClassifiedIds.push(c2[0].id)

  const { rows: c3 } = await query(
    `INSERT INTO classified_ads (slug, category_id, title, description, price_type, price_amount, currency, contact_email, status, published_at)
     VALUES ($1, $2, $3, 'توضیحات کامل آگهی رایگان برای تست فیلتر', 'free', NULL, 'SEK', 'ads@example.test', 'active', now() - interval '3 hours')
     RETURNING id`,
    [`${tag}-cls-free`, classifiedCategoryId, `کتاب ${tag} رایگان`],
  )
  createdClassifiedIds.push(c3[0].id)
})

after(async () => {
  if (createdJobIds.length) {
    await query('DELETE FROM job_ads WHERE id = ANY($1::bigint[])', [createdJobIds])
  }
  if (createdClassifiedIds.length) {
    await query('DELETE FROM classified_ads WHERE id = ANY($1::bigint[])', [createdClassifiedIds])
  }
  await app.close()
})

test('GET /api/search نتایج یکپارچه در بخش‌ها را برمی‌گرداند و ورودی کوتاه را رد می‌کند', async () => {
  const shortRes = await app.inject({ method: 'GET', url: '/api/search?q=a' })
  assert.equal(shortRes.statusCode, 422)

  const res = await app.inject({ method: 'GET', url: `/api/search?q=${encodeURIComponent(tag)}&limit=5` })
  assert.equal(res.statusCode, 200, res.body)
  const body = res.json()
  assert.equal(body.jobs.length, 2)
  assert.equal(body.classifieds.length, 3)
  assert.ok(body.total >= 5)
})

test('GET /api/jobs فیلتر employmentType و remote را دقیق اعمال می‌کند', async () => {
  const bad = await app.inject({ method: 'GET', url: '/api/jobs?employmentType=bogus' })
  assert.equal(bad.statusCode, 400)

  const remoteRes = await app.inject({
    method: 'GET',
    url: `/api/jobs?q=${encodeURIComponent(tag)}&remote=1`,
  })
  assert.equal(remoteRes.statusCode, 200)
  assert.equal(remoteRes.json().items.length, 1)
  assert.equal(remoteRes.json().items[0].slug, `${tag}-job-remote`)

  const partTimeRes = await app.inject({
    method: 'GET',
    url: `/api/jobs?q=${encodeURIComponent(tag)}&employmentType=part-time`,
  })
  assert.equal(partTimeRes.statusCode, 200)
  assert.equal(partTimeRes.json().items.length, 1)
  assert.equal(partTimeRes.json().items[0].slug, `${tag}-job-remote`)
})

test('GET /api/classifieds فیلتر priceType، بازهٔ قیمت و مرتب‌سازی قیمتی را اعمال می‌کند', async () => {
  const badSort = await app.inject({ method: 'GET', url: '/api/classifieds?sort=bad' })
  assert.equal(badSort.statusCode, 400)

  const badRange = await app.inject({ method: 'GET', url: '/api/classifieds?minPrice=1000&maxPrice=500' })
  assert.equal(badRange.statusCode, 400)

  const freeRes = await app.inject({
    method: 'GET',
    url: `/api/classifieds?q=${encodeURIComponent(tag)}&priceType=free`,
  })
  assert.equal(freeRes.statusCode, 200)
  assert.equal(freeRes.json().items.length, 1)
  assert.equal(freeRes.json().items[0].slug, `${tag}-cls-free`)

  const rangeRes = await app.inject({
    method: 'GET',
    url: `/api/classifieds?q=${encodeURIComponent(tag)}&minPrice=400&maxPrice=1000`,
  })
  assert.equal(rangeRes.statusCode, 200)
  assert.equal(rangeRes.json().items.length, 1)
  assert.equal(rangeRes.json().items[0].slug, `${tag}-cls-cheap`)

  const descRes = await app.inject({
    method: 'GET',
    url: `/api/classifieds?q=${encodeURIComponent(tag)}&sort=price_desc`,
  })
  assert.equal(descRes.statusCode, 200)
  const slugs = descRes.json().items.map((item) => item.slug)
  assert.equal(slugs[0], `${tag}-cls-expensive`)
  assert.equal(slugs[1], `${tag}-cls-cheap`)
})
