import { creativeTypeSlug } from '../placements.js'
import { CREATIVE_TYPES, EMPLOYMENT_TYPES, toIso } from './common.js'

export function toAdminNews(row) {
  return {
    id: String(row.id),
    slug: row.slug,
    title: row.title,
    summary: row.summary ?? '',
    titleSv: row.title_sv ?? null,
    excerptSv: row.excerpt_sv ?? null,
    bodySv: row.body_sv ?? '',
    coverImageUrl: row.cover_image_url ?? null,
    imageAlt: row.image_alt ?? null,
    body: row.body ?? '',
    categorySlug: row.category_slug,
    categoryLabel: row.category_name ?? '',
    sourceSlug: row.source_slug ?? null,
    sourceLabel: row.source_name ?? '',
    sourceUrl: row.source_url ?? '',
    readingTime: row.reading_time_minutes ?? null,
    status: row.status,
    publishedAt: toIso(row.published_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    ingest: row.external_id
      ? {
          clientName: row.ingest_client_name ?? null,
          externalId: row.external_id,
          sourceName: row.ingest_source_name ?? null,
          originalLanguage: row.original_language ?? null,
          originalTitle: row.original_title ?? null,
          originalPublishedAt: toIso(row.original_published_at),
          imageCredit: row.image_credit ?? null,
        }
      : null,
    reviewNote: row.review_note ?? null,
    reviewedAt: toIso(row.reviewed_at),
  }
}

export function toAdminJob(row) {
  return {
    id: String(row.id),
    slug: row.slug,
    title: row.title,
    description: row.description ?? '',
    categorySlug: row.category_slug,
    categoryLabel: row.category_name ?? '',
    citySlug: row.city_slug ?? null,
    cityLabel: row.city_name ?? '',
    employmentType: EMPLOYMENT_TYPES[row.employment_type] ?? row.employment_type,
    companyName: row.company_name ?? '',
    isRemote: row.is_remote,
    salaryMin: row.salary_min === null || row.salary_min === undefined ? null : Number(row.salary_min),
    salaryMax: row.salary_max === null || row.salary_max === undefined ? null : Number(row.salary_max),
    salaryCurrency: row.salary_currency ?? 'SEK',
    salaryPeriod: row.salary_period ?? null,
    contactEmail: row.contact_email ?? '',
    contactPhone: row.contact_phone ?? '',
    applyUrl: row.apply_url ?? '',
    status: row.status,
    publishedAt: toIso(row.published_at),
    expiresAt: toIso(row.expires_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export function toAdminClassified(row) {
  return {
    id: String(row.id),
    slug: row.slug,
    title: row.title,
    description: row.description ?? '',
    categorySlug: row.category_slug,
    categoryLabel: row.category_name ?? '',
    citySlug: row.city_slug ?? null,
    cityLabel: row.city_name ?? '',
    priceType: row.price_type,
    priceAmount:
      row.price_amount === null || row.price_amount === undefined ? null : Number(row.price_amount),
    currency: row.currency ?? 'SEK',
    contactName: row.contact_name ?? '',
    contactEmail: row.contact_email ?? '',
    contactPhone: row.contact_phone ?? '',
    status: row.status,
    publishedAt: toIso(row.published_at),
    expiresAt: toIso(row.expires_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export function toAdminAd(row) {
  return {
    id: String(row.id),
    type: CREATIVE_TYPES[row.type] ?? row.type,
    title: row.title ?? '',
    description: row.description ?? '',
    sponsor: row.sponsor ?? '',
    imageUrl: row.image_url ?? '',
    imageWidth: row.image_width ?? null,
    imageHeight: row.image_height ?? null,
    targetUrl: row.target_url,
    ctaLabel: row.cta_label ?? '',
    priority: row.priority,
    isActive: row.is_active,
    state: row.state,
    version: Number(row.version ?? 1),
    deletedAt: toIso(row.deleted_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    campaign: {
      id: String(row.campaign_id),
      name: row.campaign_name,
      status: row.campaign_status,
      startsAt: toIso(row.starts_at),
      endsAt: toIso(row.ends_at),
      budgetTotal:
        row.budget_total === null || row.budget_total === undefined ? null : Number(row.budget_total),
      version: Number(row.campaign_version ?? 1),
    },
    advertiser: {
      id: String(row.advertiser_id),
      name: row.advertiser_name,
      websiteUrl: row.advertiser_website_url ?? '',
      contactEmail: row.advertiser_contact_email ?? '',
    },
    placements: Array.isArray(row.placement_codes) ? row.placement_codes : [],
    waitlistedPlacements: Array.isArray(row.waitlisted_codes) ? row.waitlisted_codes : [],
  }
}

export function toAdminAdRequest(row) {
  return {
    id: String(row.id),
    status: row.status,
    advertiserName: row.advertiser_name,
    contactName: row.contact_name,
    contactEmail: row.contact_email ?? '',
    contactPhone: row.contact_phone ?? '',
    message: row.message ?? '',
    placement: row.placement_code ?? null,
    placementLabel: row.placement_label ?? null,
    type: row.type ? (CREATIVE_TYPES[row.type] ?? row.type) : null,
    title: row.title ?? '',
    description: row.description ?? '',
    sponsor: row.sponsor ?? '',
    imageUrl: row.image_url ?? '',
    imageWidth: row.image_width ?? null,
    imageHeight: row.image_height ?? null,
    targetUrl: row.target_url ?? null,
    ctaLabel: row.cta_label ?? '',
    reviewNote: row.review_note ?? '',
    rejectionReason: row.rejection_reason ?? '',
    internalNote: row.internal_note ?? '',
    publicToken: row.public_token ?? '',
    assignedTo: row.assigned_to ? String(row.assigned_to) : null,
    assignedToName: row.assigned_to_name ?? '',
    duplicateOf: row.duplicate_of ? String(row.duplicate_of) : null,
    placementMaxItems: Number(row.placement_max_items ?? 0),
    placementLiveAds: Number(row.placement_live_ads ?? 0),
    version: Number(row.version ?? 1),
    reviewedAt: toIso(row.reviewed_at),
    creativeId: row.creative_id ? String(row.creative_id) : null,
    agreedAmount:
      row.agreed_amount === null || row.agreed_amount === undefined
        ? null
        : Number(row.agreed_amount),
    waitingHours: row.created_at
      ? Math.max(0, Math.floor((Date.now() - new Date(row.created_at).getTime()) / 3_600_000))
      : 0,
    overdue:
      ['pending', 'needs_info'].includes(row.status) &&
      row.created_at &&
      Date.now() - new Date(row.created_at).getTime() > 48 * 3_600_000,
    createdAt: toIso(row.created_at),
  }
}

export function toAdminListing(row) {
  return {
    id: String(row.id),
    kind: row.kind,
    title: row.title,
    description: row.description ?? '',
    status: row.status,
    categoryLabel: row.category_label ?? '',
    cityLabel: row.city_label ?? '',
    contactName: row.contact_name ?? '',
    contactEmail: row.contact_email ?? '',
    contactPhone: row.contact_phone ?? '',
    companyName: row.company_name ?? '',
    employmentType: row.employment_type
      ? (EMPLOYMENT_TYPES[row.employment_type] ?? row.employment_type)
      : '',
    priceAmount: row.price_amount === null || row.price_amount === undefined ? null : Number(row.price_amount),
    priceType: row.price_type ?? '',
    salaryMin: row.salary_min === null || row.salary_min === undefined ? null : Number(row.salary_min),
    salaryMax: row.salary_max === null || row.salary_max === undefined ? null : Number(row.salary_max),
    imageUrl: row.image_url ?? '',
    duplicate: Boolean(row.duplicate_of),
    reviewNote: row.review_note ?? '',
    rejectionReason: row.rejection_reason ?? '',
    version: Number(row.version ?? 1),
    reviewedAt: toIso(row.reviewed_at),
    publishedAt: toIso(row.published_at),
    expiresAt: toIso(row.expires_at),
    createdAt: toIso(row.created_at),
  }
}

export function toAdminContentReport(row) {
  return {
    id: String(row.id),
    targetType: row.target_type,
    targetId: String(row.target_id),
    targetSlug: row.target_slug ?? '',
    targetTitle: row.target_title,
    targetUrl: row.target_url ?? '',
    reason: row.reason,
    details: row.details ?? '',
    reporterEmail: row.reporter_email ?? '',
    status: row.status,
    actionTaken: row.action_taken ?? 'none',
    reportCount: Number(row.report_count ?? 1),
    resolutionNote: row.resolution_note ?? '',
    resolvedAt: toIso(row.resolved_at),
    resolvedByName: row.resolved_by_name ?? '',
    firstReportedAt: toIso(row.first_reported_at),
    lastReportedAt: toIso(row.last_reported_at),
    waitingHours: row.first_reported_at
      ? Math.max(0, Math.floor((Date.now() - new Date(row.first_reported_at).getTime()) / 3_600_000))
      : 0,
    createdAt: toIso(row.created_at),
  }
}

export function toAdminBusiness(row) {
  return {
    id: String(row.id),
    slug: row.slug,
    name: row.name,
    tagline: row.tagline ?? '',
    description: row.description ?? '',
    categoryId: row.category_id ? String(row.category_id) : '',
    categoryLabel: row.category_name ?? '',
    cityId: row.city_id ? String(row.city_id) : '',
    cityLabel: row.city_name ?? '',
    contactEmail: row.contact_email ?? '',
    contactPhone: row.contact_phone ?? '',
    websiteUrl: row.website_url ?? '',
    logoUrl: row.logo_url ?? '',
    address: row.address ?? '',
    mapsUrl: row.maps_url ?? '',
    openingHours: row.opening_hours ?? '',
    instagramUrl: row.instagram_url ?? '',
    telegramUrl: row.telegram_url ?? '',
    submissionStatus: row.submission_status ?? 'approved',
    isPublished: row.is_published,
    publishedAt: toIso(row.published_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export function toAdminPlacement(row) {
  const imageRules = {}
  for (const [dbType, rule] of Object.entries(row.image_rules ?? {})) {
    imageRules[creativeTypeSlug(dbType)] = {
      aspectRatio: Number(rule.aspectRatio),
      minWidth: Number(rule.minWidth),
      minHeight: Number(rule.minHeight),
      tolerance: Number(rule.tolerance),
    }
  }

  return {
    code: row.code,
    label: row.label_fa,
    maxItems: row.max_items,
    isActive: row.is_active,
    liveAds: Number(row.live_ads ?? 0),
    totalAds: Number(row.total_ads ?? 0),
    basePrice: row.base_price === null || row.base_price === undefined ? null : Number(row.base_price),
    monthlyPrice:
      row.monthly_price === null || row.monthly_price === undefined ? null : Number(row.monthly_price),
    waiting: Number(row.waiting ?? 0),
    imageRules,
  }
}

export function toAdminAdvertiser(row) {
  return {
    id: String(row.id),
    name: row.name,
    contactEmail: row.contact_email ?? '',
    websiteUrl: row.website_url ?? '',
    campaignCount: Number(row.campaign_count ?? 0),
    creativeCount: Number(row.creative_count ?? 0),
    createdAt: toIso(row.created_at),
  }
}

export function toAdminCampaign(row) {
  return {
    id: String(row.id),
    advertiserId: String(row.advertiser_id),
    advertiserName: row.advertiser_name ?? '',
    name: row.name,
    status: row.status,
    startsAt: toIso(row.starts_at),
    endsAt: toIso(row.ends_at),
    budgetTotal: row.budget_total === null || row.budget_total === undefined ? null : Number(row.budget_total),
    creativeCount: Number(row.creative_count ?? 0),
    activeCreativeCount: Number(row.active_creative_count ?? 0),
    version: Number(row.version ?? 1),
    endsInDays: row.ends_at
      ? Math.ceil((new Date(row.ends_at).getTime() - Date.now()) / 86_400_000)
      : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}
