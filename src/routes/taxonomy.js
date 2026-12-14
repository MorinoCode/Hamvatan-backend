import { query } from '../db/pool.js'
import { HttpError } from '../lib/httpError.js'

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

// دسته‌بندی کسب‌وکارها — از companies distinct categorySlug است؛ در آینده می‌تواند جدولی جداگانه باشد
const BUSINESS_CATEGORIES_QUERY = `
  SELECT DISTINCT c.category_slug AS slug,
         MAX(c.category_name) AS name_fa
  FROM companies c
  JOIN locations l ON l.id = c.location_id
  WHERE l.is_active
  GROUP BY c.category_slug
  ORDER BY slug
`

export async function taxonomyRoutes(app) {
  app.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'public, max-age=300, stale-while-revalidate=60')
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