import {
  CREATIVE_TYPES,
  EMPLOYMENT_TYPES,
  formatClassifiedPrice,
  formatSalary,
  splitParagraphs,
  summarizeDescription,
  toIso,
} from './common.js'

export function toNewsItem(row) {
  const item = {
    id: String(row.id),
    slug: row.slug,
    title: row.title,
    category: row.category_slug,
    publishedAt: toIso(row.published_at),
  }

  if (row.summary) item.excerpt = row.summary
  if (row.category_name_sv?.trim()) item.categoryNameSv = row.category_name_sv.trim()
  if (row.title_sv?.trim() && row.excerpt_sv?.trim() && row.body_sv?.trim()) {
    item.titleSv = row.title_sv
    item.excerptSv = row.excerpt_sv
    const bodySv = splitParagraphs(row.body_sv)
    if (bodySv.length) item.bodySv = bodySv
  }
  const body = splitParagraphs(row.body)
  if (body.length) item.body = body
  if (row.reading_time_minutes) item.readingTime = row.reading_time_minutes
  if (row.source_name) item.source = row.source_name
  if (row.source_url) item.sourceUrl = row.source_url
  if (row.cover_image_url) item.image = row.cover_image_url
  if (row.image_alt) item.imageAlt = row.image_alt
  const updatedAt = toIso(row.updated_at)
  if (updatedAt) item.updatedAt = updatedAt

  return item
}

export function toBusinessItem(row) {
  const item = {
    id: String(row.id),
    slug: row.slug,
    name: row.name,
  }

  if (row.tagline) item.tagline = row.tagline
  const body = splitParagraphs(row.description)
  if (body.length) item.description = body

  if (row.category_slug) item.category = row.category_slug
  if (row.category_name) item.categoryLabel = row.category_name
  if (row.city_slug) item.city = row.city_slug
  if (row.city_name) item.cityLabel = row.city_name
  if (row.website_url) item.websiteUrl = row.website_url
  if (row.logo_url) item.logoUrl = row.logo_url
  if (row.contact_email) item.contactEmail = row.contact_email
  if (row.contact_phone) item.contactPhone = row.contact_phone
  if (row.address) item.address = row.address
  if (row.maps_url) item.mapsUrl = row.maps_url
  if (row.opening_hours) item.openingHours = row.opening_hours
  if (row.instagram_url) item.instagramUrl = row.instagram_url
  if (row.telegram_url) item.telegramUrl = row.telegram_url
  if (row.is_verified) item.isVerified = true

  const publishedAt = toIso(row.published_at)
  if (publishedAt) item.publishedAt = publishedAt

  return item
}

export function toJobItem(row, { withContact = false, withDescription = false } = {}) {
  const item = {
    id: String(row.id),
    slug: row.slug,
    title: row.title,
    company: row.company_display_name ?? '—',
    category: row.category_slug,
    type: EMPLOYMENT_TYPES[row.employment_type] ?? row.employment_type,
    publishedAt: toIso(row.published_at),
  }

  if (withDescription) item.description = row.description
  else item.summary = summarizeDescription(row.description)

  if (row.city_slug) item.city = row.city_slug
  if (row.city_name_sv) item.cityNameSv = row.city_name_sv
  if (row.city_county) item.cityCounty = row.city_county
  if (typeof row.is_remote === 'boolean') item.isRemote = row.is_remote
  if (row.company_website_url) item.companyWebsiteUrl = row.company_website_url

  const salary = formatSalary(row)
  if (salary) item.salary = salary

  const languages = Array.isArray(row.language_names) ? row.language_names : []
  if (languages.length) item.languages = languages

  if (withContact) {
    if (row.apply_url) item.applyUrl = row.apply_url
    if (row.contact_email) item.contactEmail = row.contact_email
    if (row.contact_phone) item.contactPhone = row.contact_phone
  }

  if (withDescription) {
    const expiresAt = toIso(row.expires_at)
    if (expiresAt) item.expiresAt = expiresAt
    if (row.company_logo_url) item.companyLogoUrl = row.company_logo_url
    const min = row.salary_min === null || row.salary_min === undefined ? null : Number(row.salary_min)
    const max = row.salary_max === null || row.salary_max === undefined ? null : Number(row.salary_max)
    if (min !== null || max !== null) {
      item.salaryMin = min
      item.salaryMax = max
      item.salaryCurrency = row.salary_currency ?? 'SEK'
      if (row.salary_period) item.salaryPeriod = row.salary_period
    }
  }

  return item
}

export function toClassifiedItem(row, { withContact = false, withDescription = false } = {}) {
  const item = {
    id: String(row.id),
    slug: row.slug,
    title: row.title,
    category: row.category_slug,
    publishedAt: toIso(row.published_at),
  }

  if (withDescription) item.description = row.description
  else item.summary = summarizeDescription(row.description)

  if (row.city_slug) item.city = row.city_slug

  const price = formatClassifiedPrice(row)
  if (price) item.price = price

  if (row.image?.url) {
    item.image = {
      url: row.image.url,
      width: row.image.width,
      height: row.image.height,
    }
  }

  if (Array.isArray(row.images) && row.images.length > 0) {
    item.images = row.images
      .filter((img) => img && img.url)
      .map((img) => ({
        url: img.url,
        width: img.width ?? null,
        height: img.height ?? null,
      }))
    if (!item.image && item.images[0]) {
      item.image = item.images[0]
    }
  }

  if (withContact) {
    if (row.contact_name) item.contactName = row.contact_name
    if (row.contact_email) item.contactEmail = row.contact_email
    if (row.contact_phone) item.contactPhone = row.contact_phone
  }

  if (withDescription) {
    if (row.price_type) item.priceType = row.price_type
    const priceAmount =
      row.price_amount === null || row.price_amount === undefined ? null : Number(row.price_amount)
    if (priceAmount !== null) item.priceAmount = priceAmount
    if (row.currency) item.currency = row.currency
    const expiresAt = toIso(row.expires_at)
    if (expiresAt) item.expiresAt = expiresAt
    const updatedAt = toIso(row.updated_at)
    if (updatedAt) item.updatedAt = updatedAt
    if (row.city_name_sv) item.cityNameSv = row.city_name_sv
    if (row.city_county) item.cityCounty = row.city_county
  }

  return item
}

export function toAdItem(row, placement) {
  const ad = {
    id: String(row.id),
    type: CREATIVE_TYPES[row.type] ?? row.type,
    placement,
    targetUrl: row.target_url ?? null,
  }

  if (row.title) ad.title = row.title
  if (row.description) ad.description = row.description
  if (row.sponsor) ad.sponsor = row.sponsor

  if (row.image_url) {
    ad.imageUrl = row.image_url
    if (row.image_width) ad.imageWidth = row.image_width
    if (row.image_height) ad.imageHeight = row.image_height
  }

  if (row.cta_label) ad.ctaLabel = row.cta_label

  return ad
}
