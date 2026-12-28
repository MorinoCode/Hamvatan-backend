import { query } from '../db/pool.js'

// تعداد localidadهای فعال برای autocomplete
const LOCATIONS_QUERY = `
  SELECT slug, name_fa
  FROM locations
  WHERE is_active
  ORDER BY sort_order, name_fa
`

// دسته‌بندی مشاغل
const JOB_CATEGORIES_QUERY = `
  SELECT slug, name_fa
  FROM job_categories
  WHERE is_active
  ORDER BY sort_order, name_fa
`

// دسته‌بندی متفرقه
const CLASSIFIED_CATEGORIES_QUERY = `
  SELECT slug, name_fa
  FROM classified_categories
  WHERE is_active
  ORDER BY sort_order, name_fa
`

// دسته‌بندی کسب‌وکارها (جدول business_categories؛ همان منبع پنل ادمین)
const BUSINESS_CATEGORIES_QUERY = `
  SELECT slug, name_fa
  FROM business_categories
  WHERE is_active
  ORDER BY sort_order, name_fa
`

export async function taxonomyRoutes(app) {
  app.addHook('onSend', async (_request, reply) => {
    if (reply.statusCode === 200) {
      reply.header('Cache-Control', 'public, max-age=300, stale-while-revalidate=60')
    } else {
      reply.header('Cache-Control', 'no-store')
    }
  })

  // کلاسیک: دسته‌ها + شهرها
  app.get('/classifieds', async () => {
    const [categories, locations] = await Promise.all([
      query(CLASSIFIED_CATEGORIES_QUERY),
      query(LOCATIONS_QUERY),
    ])
    return { categories: categories.rows, locations: locations.rows }
  })

  // مشاغل: دسته‌ها + شهرها
  app.get('/jobs', async () => {
    const [categories, locations] = await Promise.all([
      query(JOB_CATEGORIES_QUERY),
      query(LOCATIONS_QUERY),
    ])
    return { categories: categories.rows, locations: locations.rows }
  })

  // کسب‌وکارها: دسته‌ها + شهرها
  app.get('/businesses', async () => {
    const [categories, locations] = await Promise.all([
      query(BUSINESS_CATEGORIES_QUERY),
      query(LOCATIONS_QUERY),
    ])
    return { categories: categories.rows, locations: locations.rows }
  })

  // همه در یک درخواست (برای preload اولیه)
  app.get('/', async () => {
    const [classifieds, jobs, businesses, locations] = await Promise.all([
      query(CLASSIFIED_CATEGORIES_QUERY),
      query(JOB_CATEGORIES_QUERY),
      query(BUSINESS_CATEGORIES_QUERY),
      query(LOCATIONS_QUERY),
    ])
    return {
      classifieds: { categories: classifieds.rows },
      jobs: { categories: jobs.rows },
      businesses: { categories: businesses.rows },
      locations: locations.rows,
    }
  })
}