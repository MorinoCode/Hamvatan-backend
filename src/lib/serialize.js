// تنها جایی که ردیف‌های دیتابیس (snake_case) به قرارداد JSON فرانت‌اند
// (frontend/src/types/index.ts) تبدیل می‌شوند. ستون‌های خالی از خروجی حذف
// می‌شوند تا فیلدهای اختیاری در تایپ فرانت‌اند واقعاً «نیامده» باشند، نه null.

import { creativeTypeSlug } from './placements.js'

const numberFormatter = new Intl.NumberFormat('fa-IR', { maximumFractionDigits: 0 })

// enum دیتابیس با اسلاگ فرانت‌اند هم‌نام نیست (full_time ↔ full-time).
const EMPLOYMENT_TYPES = {
  full_time: 'full-time',
  part_time: 'part-time',
  remote: 'remote',
  internship: 'internship',
  temporary: 'temporary',
}

const CREATIVE_TYPES = {
  banner: 'banner',
  sponsored_card: 'sponsored-card',
  text_link: 'text-link',
}

const SALARY_PERIODS = {
  hour: 'ساعت',
  month: 'ماه',
  year: 'سال',
  total: 'کل',
}

const CURRENCY_LABELS = { SEK: 'کرون' }

function toIso(value) {
  return value ? new Date(value).toISOString() : null
}

function currencyLabel(code) {
  return CURRENCY_LABELS[code] ?? code
}

const SUMMARY_MAX_LENGTH = 160

/**
 * خلاصهٔ کوتاه فهرست از متن کامل آگهی/خبر.
 *
 * فاصله‌ها/خط‌های جدید یکی می‌شوند و متن روی مرز واژه بریده می‌شود
 * (حداکثر ۱۶۰ نویسه + «…»). پاسخ‌های فهرست همین را می‌برند تا متن تا ۲۰۰۰
 * نویسه در پهنای باند و DOM کارت‌ها تکرار نشود.
 */
export function summarizeDescription(value, maxLength = SUMMARY_MAX_LENGTH) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= maxLength) return text

  const slice = text.slice(0, maxLength)
  const boundary = slice.lastIndexOf(' ')
  // اگر مرز واژه خیلی عقب باشد (یک واژهٔ بسیار بلند)، برش سخت در maxLength.
  const cut = boundary >= Math.floor(maxLength * 0.6) ? slice.slice(0, boundary) : slice
  return `${cut.trimEnd()}…`
}

/** متن خبر/آگهی به پاراگراف‌ها می‌شکند؛ جداکننده = یک خط خالی. */
export function splitParagraphs(text) {
  return String(text ?? '')
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
}

function formatSalary(row) {
  const min = row.salary_min === null ? null : Number(row.salary_min)
  const max = row.salary_max === null ? null : Number(row.salary_max)
  if (min === null && max === null) return null

  const amount =
    min !== null && max !== null && min !== max
      ? `${numberFormatter.format(min)} تا ${numberFormatter.format(max)}`
      : numberFormatter.format(min ?? max)

  const period = SALARY_PERIODS[row.salary_period]
  return `${amount} ${currencyLabel(row.salary_currency)}${period ? ` در ${period}` : ''}`
}

function formatClassifiedPrice(row) {
  if (row.price_type === 'free') return 'رایگان'
  if (row.price_amount === null) return row.price_type === 'negotiable' ? 'توافقی' : null

  const suffix = row.price_type === 'per_month' ? ' در ماه' : ''
  return `${numberFormatter.format(Number(row.price_amount))} ${currencyLabel(row.currency)}${suffix}`
}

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
  // نسخهٔ سوئدی اختیاری است و فقط وقتی «کامل» است که تیتر، چکیده و متن سوئدی
  // هر سه پر باشند؛ نیمه‌ترجمه به کلاینت نمی‌آید تا هیچ‌جا تیتر سوئدی با متن
  // فارسی قاطی نشود (همان قاعده‌ای که hreflang/SSR/نقشهٔ سایت هم پیاده می‌کنند).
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
  // نشانی خبر اصلی؛ همان که در صفحه «منبع: …» دیده می‌شود و در JSON-LD به
  // صورت `isBasedOn`/`citation` می‌آید تا ترجمه/بازنشر انتساب داشته باشد.
  if (row.source_url) item.sourceUrl = row.source_url
  // تصویر کاور فقط وقتی در دیتابیس ثبت شده باشد می‌آید (خبر بدون تصویر هم معتبر است).
  if (row.cover_image_url) item.image = row.cover_image_url
  // متن جانشین همان کاور؛ خالی/نبودنش یعنی تصویر تزئینی رندر می‌شود (ردیف‌های
  // قدیمی که پیش از الزامی‌شدن alt ساخته شده‌اند).
  if (row.image_alt) item.imageAlt = row.image_alt
  const updatedAt = toIso(row.updated_at)
  if (updatedAt) item.updatedAt = updatedAt

  return item
}

// خبر در پنل با متن خام (برای ویرایش) و شناسه‌های مرجع برمی‌گردد؛ شکل عمومی
// همان `toNewsItem` است تا هر دو صفحه یک ساختار داشته باشند.
export function toAdminNews(row) {
  return {
    id: String(row.id),
    slug: row.slug,
    title: row.title,
    summary: row.summary ?? '',
    // پنل برای «تعریف‌نشده» null می‌گیرد (نه رشتهٔ خالی)، تا خالی/فاصله هیچ‌وقت
    // به‌عنوان متن واقعی دور نزند؛ فرم خودش null را به '' تبدیل می‌کند.
    titleSv: row.title_sv ?? null,
    excerptSv: row.excerpt_sv ?? null,
    bodySv: row.body_sv ?? '',
    // تصویر منتخب خبر؛ null یعنی خبر بدون کاور (فرم فیلد خالی را همین می‌فرستد).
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
    // خبرِ ابزار خودکار: فرستنده و اطلاعات اصل خبر برای بازبینی ترجمه.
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

export function toBusinessItem(row) {
  const item = {
    id: String(row.id),
    slug: row.slug,
    name: row.name,
  }

  if (row.tagline) item.tagline = row.tagline

  // متن معرفی در صفحه جزئیات به پاراگراف شکسته می‌شود؛ فهرست هم از همان استفاده می‌کند.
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
  if (row.is_verified) item.isVerified = true

  const publishedAt = toIso(row.published_at)
  if (publishedAt) item.publishedAt = publishedAt

  return item
}

// `withContact` فقط در صفحه جزئیات روشن می‌شود؛ فهرست آگهی‌ها تماس آگهی‌دهنده
// را برنمی‌گرداند و راه درخواست فقط وقتی لازم است که کاربر آگهی را باز کرده باشد.
//
// `withDescription` هم همین‌طور: فهرست فقط `summary` کوتاه می‌برد و متن کامل
// (که می‌تواند ۲۰۰۰ نویسه باشد) مخصوص صفحهٔ جزئیات است.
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

  // فقط جزئیات: مهلت درخواست، لوگوی کارفرما و حقوق خام. JSON-LD برای
  // validThrough/baseSalary به همین مقادیر واقعی (نه رشتهٔ نمایشی) نیاز دارد.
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

// آگهی کاری در پنل با فیلدهای خام و شناسه‌های مرجع برمی‌گردد؛ شکل عمومی همان
// `toJobItem` است تا سایت و پنل یک قرارداد داشته باشند.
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

// مثل آگهی کاری، تماس آگهی‌دهنده فقط در جزئیات برمی‌گردد تا راه تماس آگهی
// تأییدشده روی سایت کار کند و داده تماس در فهرست‌ها تکرار نشود. متن کامل هم
// مثل آگهی کاری فقط در جزئیات می‌آید و فهرست خلاصهٔ کوتاه می‌برد.
// تصویر آگهی (اولین عکس) در هر دو حالت (فهرست و جزئیات) برمی‌گردد.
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

  // تصویر: ابject با url، width، height برای responsiveImage
  if (row.image?.url) {
    item.image = {
      url: row.image.url,
      width: row.image.width,
      height: row.image.height,
    }
  }

  if (withContact) {
    if (row.contact_name) item.contactName = row.contact_name
    if (row.contact_email) item.contactEmail = row.contact_email
    if (row.contact_phone) item.contactPhone = row.contact_phone
  }

  // فقط جزئیات: قیمت خام، انقضا/به‌روزرسانی و نام سوئدی شهر برای JSON-LD و متادیتای صفحه.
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

// آگهی متفرقه در پنل با فیلدهای خام برمی‌گردد؛ شکل عمومی همان
// `toClassifiedItem` است تا سایت و پنل یک قرارداد داشته باشند.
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

// --- پنل مدیریت -------------------------------------------------------------
// همان قرارداد snake_case → camelCase؛ پنل به فیلدهای خام بیشتری نیاز دارد
// (وضعیت کمپین، بازه، جایگاه‌ها) تا بتواند از همان‌جا آگهی را ویرایش کند.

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
      budgetTotal: row.budget_total === null || row.budget_total === undefined ? null : Number(row.budget_total),
      version: Number(row.campaign_version ?? 1),
    },
    advertiser: {
      id: String(row.advertiser_id),
      name: row.advertiser_name,
      websiteUrl: row.advertiser_website_url ?? '',
      contactEmail: row.advertiser_contact_email ?? '',
    },
    placements: Array.isArray(row.placement_codes) ? row.placement_codes : [],
    // جایگاه‌هایی که در صف انتظارند و هنوز نمایش داده نمی‌شوند.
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
    // سن درخواست برای نشان SLA؛ محاسبه سمت سرور از ساعت سیستم مرورگر مستقل است.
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

/** ردیف صف بازبینی آگهی‌های کاربر (متفرقه یا کاری). */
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

/** ردیف گزارش تخلف؛ عنوان/نشانی snapshot همان لحظهٔ ثبت است. */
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
    // سن گزارش برای اولویت‌بندی صف، مستقل از ساعت مرورگر.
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
    waiting: Number(row.waiting ?? 0),
    // همان قواعدی که سرور در تأیید/ذخیره اعمال می‌کند؛ پنل هشدار را از این می‌سازد.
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
    // برای هشدار «در حال اتمام»؛ منفی یعنی چند روز پیش تمام شده است.
    endsInDays: row.ends_at
      ? Math.ceil((new Date(row.ends_at).getTime() - Date.now()) / 86_400_000)
      : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export function toAdItem(row, placement) {
  const ad = {
    id: String(row.id),
    type: CREATIVE_TYPES[row.type] ?? row.type,
    placement,
    // لینک اختیاری است؛ تبلیغ بدون لینک هم می‌تواند نمایش داده شود.
    targetUrl: row.target_url ?? null,
  }

  if (row.title) ad.title = row.title
  if (row.description) ad.description = row.description
  if (row.sponsor) ad.sponsor = row.sponsor

  // ابعاد تصویر برای جلوگیری از پرش چیدمان (CLS) همراه آن می‌آید.
  if (row.image_url) {
    ad.imageUrl = row.image_url
    if (row.image_width) ad.imageWidth = row.image_width
    if (row.image_height) ad.imageHeight = row.image_height
  }

  if (row.cta_label) ad.ctaLabel = row.cta_label

  return ad
}
