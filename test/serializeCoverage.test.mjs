import assert from 'node:assert/strict'
import test from 'node:test'
import {
  splitParagraphs,
  summarizeDescription,
  toAdminAd,
  toAdminAdRequest,
  toAdminAdvertiser,
  toAdminBusiness,
  toAdminCampaign,
  toAdminClassified,
  toAdminContentReport,
  toAdminJob,
  toAdminListing,
  toAdminNews,
  toAdminPlacement,
  toAdItem,
  toBusinessItem,
  toClassifiedItem,
  toJobItem,
  toNewsItem,
} from '../src/lib/serialize.js'

// قرارداد JSON: هر دو حالت «ردیف کامل» و «ستون‌های خالی» باید بدون استثنا و
// با همان فیلدهای اختیاری/پیش‌فرض درست برگردند. اینجا هیچ فراخوانی بی‌ادعا نیست.

const iso = '2026-01-02T03:04:05.000Z'

test('summarizeDescription trims, word-bounds and handles long single words', () => {
  assert.equal(summarizeDescription(null), '')
  assert.equal(summarizeDescription('  a\n\n b  '), 'a b')
  assert.equal(summarizeDescription('short'), 'short')

  const longWords = `${'word '.repeat(40)}end`
  const summary = summarizeDescription(longWords)
  assert.ok(summary.endsWith('…'))
  assert.ok(summary.length <= 161)
  assert.ok(!summary.slice(0, -1).endsWith(' '))

  const oneWord = 'x'.repeat(200)
  assert.equal(summarizeDescription(oneWord), `${'x'.repeat(160)}…`)
})

test('splitParagraphs keeps non-empty paragraphs only', () => {
  assert.deepEqual(splitParagraphs('one\n\ntwo'), ['one', 'two'])
  assert.deepEqual(splitParagraphs('  one  \n \n  two \n'), ['one', 'two'])
  assert.deepEqual(splitParagraphs(''), [])
  assert.deepEqual(splitParagraphs(null), [])
})

test('toNewsItem includes optional fields only when present', () => {
  const minimal = toNewsItem({
    id: 1,
    slug: 's',
    title: 't',
    category_slug: 'c',
    published_at: iso,
  })
  assert.deepEqual(minimal, { id: '1', slug: 's', title: 't', category: 'c', publishedAt: iso })

  const full = toNewsItem({
    id: 2,
    slug: 's2',
    title: 't2',
    category_slug: 'c2',
    published_at: iso,
    summary: 'sum',
    title_sv: ' Rubrik ',
    excerpt_sv: ' Sammanfattning ',
    body_sv: 'stycke ett\n\nstycke två',
    body: 'para one\n\npara two',
    reading_time_minutes: 4,
    source_name: 'Source',
    source_url: 'https://example.test/news',
    category_name_sv: ' Migration & Uppehållstillstånd ',
    cover_image_url: '/api/media/news/a.png',
    image_alt: 'alt',
    updated_at: iso,
  })
  assert.equal(full.excerpt, 'sum')
  assert.equal(full.categoryNameSv, 'Migration & Uppehållstillstånd')
  assert.equal(full.titleSv, ' Rubrik ')
  assert.deepEqual(full.bodySv, ['stycke ett', 'stycke två'])
  assert.deepEqual(full.body, ['para one', 'para two'])
  assert.equal(full.readingTime, 4)
  assert.equal(full.source, 'Source')
  assert.equal(full.sourceUrl, 'https://example.test/news')
  assert.equal(full.image, '/api/media/news/a.png')
  assert.equal(full.imageAlt, 'alt')
  assert.equal(full.updatedAt, iso)

  const partialSwedish = toNewsItem({
    id: 3,
    slug: 's3',
    title: 't3',
    category_slug: 'c3',
    published_at: iso,
    title_sv: 'Rubrik',
    excerpt_sv: '',
    body_sv: 'text',
    body: '',
    reading_time_minutes: 0,
  })
  assert.equal(partialSwedish.titleSv, undefined)
  assert.equal(partialSwedish.bodySv, undefined)
  assert.equal(partialSwedish.body, undefined)
  assert.equal(partialSwedish.readingTime, undefined)
})

test('toAdminNews and toAdminJob fill defaults and convert numbers/dates', () => {
  const news = toAdminNews({ id: 1, slug: 's', title: 't', category_slug: 'c', status: 'draft' })
  assert.equal(news.summary, '')
  assert.equal(news.titleSv, null)
  assert.equal(news.excerptSv, null)
  assert.equal(news.bodySv, '')
  assert.equal(news.coverImageUrl, null)
  assert.equal(news.imageAlt, null)
  assert.equal(news.body, '')
  assert.equal(news.categoryLabel, '')
  assert.equal(news.sourceSlug, null)
  assert.equal(news.sourceLabel, '')
  assert.equal(news.sourceUrl, '')
  assert.equal(news.readingTime, null)
  assert.equal(news.publishedAt, null)

  const fullNews = toAdminNews({
    id: 2,
    slug: 's',
    title: 't',
    summary: 'sum',
    title_sv: 'sv',
    excerpt_sv: 'ex',
    body_sv: 'body-sv',
    cover_image_url: '/img',
    image_alt: 'alt',
    body: 'body',
    category_slug: 'c',
    category_name: 'cat',
    source_slug: 'src',
    source_name: 'Source',
    source_url: 'https://example.test',
    reading_time_minutes: 2,
    status: 'published',
    published_at: iso,
    created_at: iso,
    updated_at: iso,
  })
  assert.equal(fullNews.titleSv, 'sv')
  assert.equal(fullNews.coverImageUrl, '/img')
  assert.equal(fullNews.readingTime, 2)
  assert.equal(fullNews.publishedAt, iso)

  const job = toAdminJob({
    id: 3,
    slug: 'j',
    title: 'Job',
    category_slug: 'it',
    employment_type: 'full_time',
    is_remote: true,
    salary_min: '100',
    salary_max: 200,
    status: 'active',
  })
  assert.equal(job.description, '')
  assert.equal(job.employmentType, 'full-time')
  assert.equal(job.citySlug, null)
  assert.equal(job.salaryMin, 100)
  assert.equal(job.salaryMax, 200)
  assert.equal(job.salaryCurrency, 'SEK')
  assert.equal(job.salaryPeriod, null)
  assert.equal(job.contactEmail, '')
  assert.equal(job.applyUrl, '')
  assert.equal(job.publishedAt, null)

  const jobDefaults = toAdminJob({ id: 4, slug: 'j2', title: 'J', category_slug: 'x' })
  assert.equal(jobDefaults.salaryMin, null)
  assert.equal(jobDefaults.salaryMax, null)
})

test('public business/job/classified items include contacts only on detail', () => {
  const business = toBusinessItem({
    id: 1,
    slug: 'b',
    name: 'B',
    tagline: 'tag',
    description: 'one\n\ntwo',
    category_slug: 'cat',
    category_name: 'Cat',
    city_slug: 'city',
    city_name: 'City',
    website_url: 'https://example.test',
    logo_url: '/logo.png',
    contact_email: 'b@example.test',
    contact_phone: '+46',
    is_verified: true,
    published_at: iso,
  })
  assert.deepEqual(business.description, ['one', 'two'])
  assert.equal(business.category, 'cat')
  assert.equal(business.cityLabel, 'City')
  assert.equal(business.isVerified, true)
  assert.equal(business.publishedAt, iso)
  assert.equal(business.contactEmail, 'b@example.test')

  const minimalBusiness = toBusinessItem({ id: 2, slug: 'b2', name: 'B2' })
  assert.equal(minimalBusiness.tagline, undefined)
  assert.equal(minimalBusiness.description, undefined)
  assert.equal(minimalBusiness.websiteUrl, undefined)
  assert.equal(minimalBusiness.publishedAt, undefined)

  const jobList = toJobItem({
    id: 1,
    slug: 'j',
    title: 'J',
    company_display_name: 'Co',
    category_slug: 'it',
    employment_type: 'part_time',
    is_remote: false,
    description: 'a '.repeat(200),
    city_slug: 'stockholm',
    city_name_sv: 'Stockholm',
    city_county: 'Stockholms län',
    company_website_url: 'https://company.example.test',
    salary_min: 100,
    salary_max: 200,
    salary_period: 'month',
    salary_currency: 'SEK',
    language_names: ['fa', 'sv'],
    published_at: iso,
    apply_url: 'https://apply.test',
    contact_email: 'j@example.test',
  })
  assert.equal(jobList.company, 'Co')
  assert.equal(jobList.type, 'part-time')
  assert.equal(jobList.isRemote, false)
  assert.equal(jobList.cityNameSv, 'Stockholm')
  assert.equal(jobList.cityCounty, 'Stockholms län')
  assert.equal(jobList.companyWebsiteUrl, 'https://company.example.test')
  assert.ok(jobList.summary.endsWith('…'))
  assert.equal(jobList.city, 'stockholm')
  assert.match(jobList.salary, /۱۰۰ تا ۲۰۰ کرون در ماه/)
  assert.deepEqual(jobList.languages, ['fa', 'sv'])
  assert.equal(jobList.applyUrl, undefined)
  assert.equal(jobList.contactEmail, undefined)

  const jobDetail = toJobItem(
    {
      id: 2,
      slug: 'j2',
      title: 'J2',
      company_display_name: null,
      category_slug: 'it',
      employment_type: 'unknown_type',
      description: 'desc',
      salary_min: null,
      salary_max: null,
      is_remote: true,
      published_at: iso,
      expires_at: iso,
      company_logo_url: '/logo',
      apply_url: 'https://apply.test',
      contact_email: 'j@example.test',
      salary_currency: null,
      salary_period: 'year',
    },
    { withContact: true, withDescription: true },
  )
  assert.equal(jobDetail.company, '—')
  assert.equal(jobDetail.type, 'unknown_type')
  assert.equal(jobDetail.isRemote, true)
  assert.equal(jobDetail.companyWebsiteUrl, undefined)
  assert.equal(jobDetail.cityNameSv, undefined)
  assert.equal(jobDetail.cityCounty, undefined)
  assert.equal(jobDetail.description, 'desc')
  assert.equal(jobDetail.expiresAt, iso)
  assert.equal(jobDetail.companyLogoUrl, '/logo')
  assert.equal(jobDetail.applyUrl, 'https://apply.test')
  assert.equal(jobDetail.contactEmail, 'j@example.test')
  assert.equal(jobDetail.salaryMin, undefined)
  assert.equal(jobDetail.salaryPeriod, undefined)

  const salaryOnlyMax = toJobItem(
    {
      id: 3,
      slug: 'j3',
      title: 'J3',
      category_slug: 'it',
      employment_type: 'remote',
      description: '',
      salary_min: 500,
      salary_max: 500,
      salary_period: 'hour',
      salary_currency: 'EUR',
    },
    { withDescription: true },
  )
  assert.match(salaryOnlyMax.salary, /۵۰۰ EUR/)
  assert.equal(salaryOnlyMax.salaryMin, 500)
  assert.equal(salaryOnlyMax.salaryMax, 500)
  assert.equal(salaryOnlyMax.salaryCurrency, 'EUR')
  assert.equal(salaryOnlyMax.salaryPeriod, 'hour')

  const classifiedList = toClassifiedItem({
    id: 1,
    slug: 'c',
    title: 'C',
    category_slug: 'housing',
    description: 'a '.repeat(200),
    city_slug: 'stockholm',
    price_type: 'fixed',
    price_amount: 1000,
    currency: 'SEK',
    contact_name: 'N',
    contact_email: 'e@example.test',
    contact_phone: '1',
    published_at: iso,
    expires_at: iso,
    updated_at: iso,
    city_name_sv: 'Stockholm',
    city_county: 'Stockholms län',
  })
  assert.ok(classifiedList.summary.endsWith('…'))
  assert.match(classifiedList.price, /۱[٬,]?۰۰۰ کرون/)
  assert.equal(classifiedList.contactEmail, undefined)
  assert.equal(classifiedList.priceAmount, undefined)
  assert.equal(classifiedList.priceType, undefined)
  assert.equal(classifiedList.currency, undefined)
  assert.equal(classifiedList.expiresAt, undefined)
  assert.equal(classifiedList.updatedAt, undefined)
  assert.equal(classifiedList.cityNameSv, undefined)
  assert.equal(classifiedList.cityCounty, undefined)

  const classifiedDetail = toClassifiedItem(
    {
      id: 2,
      slug: 'c2',
      title: 'C2',
      category_slug: 'housing',
      description: 'desc',
      price_type: 'fixed',
      price_amount: 0,
      currency: 'SEK',
      published_at: iso,
      expires_at: iso,
      updated_at: iso,
      city_name_sv: 'Göteborg',
      city_county: 'Västra Götalands län',
      contact_name: 'N',
      contact_email: 'e@example.test',
      contact_phone: '1',
    },
    { withContact: true, withDescription: true },
  )
  assert.equal(classifiedDetail.priceType, 'fixed')
  assert.equal(classifiedDetail.priceAmount, 0)
  assert.equal(classifiedDetail.currency, 'SEK')
  assert.equal(classifiedDetail.expiresAt, iso)
  assert.equal(classifiedDetail.updatedAt, iso)
  assert.equal(classifiedDetail.cityNameSv, 'Göteborg')
  assert.equal(classifiedDetail.cityCounty, 'Västra Götalands län')
  assert.equal(classifiedDetail.description, 'desc')
  assert.equal(classifiedDetail.contactName, 'N')
  assert.equal(classifiedDetail.contactEmail, 'e@example.test')

  const classifiedFree = toClassifiedItem(
    {
      id: 22,
      slug: 'c22',
      title: 'C22',
      category_slug: 'housing',
      description: 'desc',
      price_type: 'free',
      price_amount: null,
      published_at: iso,
    },
    { withDescription: true },
  )
  assert.equal(classifiedFree.price, 'رایگان')
  assert.equal(classifiedFree.priceType, 'free')
  assert.equal(classifiedFree.priceAmount, undefined)

  const negotiable = toClassifiedItem({ id: 3, slug: 'c3', title: 'C3', price_type: 'negotiable', price_amount: null })
  assert.equal(negotiable.price, 'توافقی')
  const monthly = toClassifiedItem({ id: 4, slug: 'c4', title: 'C4', price_type: 'per_month', price_amount: 200, currency: 'EUR' })
  assert.match(monthly.price, /۲۰۰ EUR در ماه/)
  const noPrice = toClassifiedItem({ id: 5, slug: 'c5', title: 'C5', price_type: 'fixed', price_amount: null })
  assert.equal(noPrice.price, undefined)
})

test('admin ad/listings/business/placement/advertiser/campaign serializers fill defaults', () => {
  const ad = toAdminAd({ id: 1 })
  assert.equal(ad.type, undefined)
  assert.equal(ad.imageWidth, null)
  assert.equal(ad.version, 1)
  assert.equal(ad.deletedAt, null)
  assert.deepEqual(ad.placements, [])
  assert.deepEqual(ad.waitlistedPlacements, [])
  assert.equal(ad.campaign.version, 1)
  assert.equal(ad.campaign.budgetTotal, null)
  assert.equal(ad.advertiser.websiteUrl, '')

  const fullAd = toAdminAd({
    id: 2,
    type: 'sponsored_card',
    title: 'T',
    description: 'D',
    sponsor: 'S',
    image_url: '/i',
    image_width: 10,
    image_height: 20,
    target_url: null,
    cta_label: 'C',
    priority: 3,
    is_active: false,
    state: 'paused',
    version: 2,
    campaign_id: 5,
    campaign_name: 'Camp',
    campaign_status: 'active',
    starts_at: iso,
    ends_at: iso,
    budget_total: '100',
    campaign_version: 4,
    advertiser_id: 6,
    advertiser_name: 'Adv',
    advertiser_website_url: 'https://a',
    advertiser_contact_email: 'a@example.test',
    placement_codes: ['home-hero'],
    waitlisted_codes: ['news-top'],
  })
  assert.equal(fullAd.type, 'sponsored-card')
  assert.equal(fullAd.campaign.budgetTotal, 100)
  assert.equal(fullAd.advertiser.id, '6')
  assert.deepEqual(fullAd.placements, ['home-hero'])

  const request = toAdminAdRequest({ id: 1, status: 'pending' })
  assert.equal(request.type, null)
  assert.equal(request.placement, null)
  assert.equal(request.assignedTo, null)
  assert.equal(request.duplicateOf, null)
  assert.equal(request.version, 1)
  assert.equal(request.waitingHours, 0)
  assert.equal(request.overdue, undefined)
  assert.equal(request.agreedAmount, null)

  const oldRequest = toAdminAdRequest({
    id: 2,
    status: 'needs_info',
    created_at: '2020-01-01T00:00:00.000Z',
    assigned_to: 4,
    duplicate_of: 3,
    creative_id: 8,
    agreed_amount: '500',
    placement_code: 'home-hero',
    placement_label: 'Hero',
    type: 'text_link',
    placement_max_items: 2,
    placement_live_ads: 1,
  })
  assert.equal(oldRequest.assignedTo, '4')
  assert.equal(oldRequest.duplicateOf, '3')
  assert.equal(oldRequest.creativeId, '8')
  assert.equal(oldRequest.agreedAmount, 500)
  assert.equal(oldRequest.type, 'text-link')
  assert.equal(oldRequest.overdue, true)
  assert.ok(oldRequest.waitingHours > 0)

  const listing = toAdminListing({ id: 1, kind: 'job', title: 'T', status: 'pending_review' })
  assert.equal(listing.employmentType, '')
  assert.equal(listing.priceAmount, null)
  assert.equal(listing.duplicate, false)
  assert.equal(listing.reviewedAt, null)
  const listingFull = toAdminListing({
    id: 2,
    kind: 'job',
    title: 'T',
    employment_type: 'full_time',
    duplicate_of: 1,
    price_amount: '100',
    salary_min: '10',
    salary_max: 20,
  })
  assert.equal(listingFull.employmentType, 'full-time')
  assert.equal(listingFull.duplicate, true)
  assert.equal(listingFull.priceAmount, 100)

  const report = toAdminContentReport({ id: 1, target_type: 'job', target_id: 2, target_title: 'T', reason: 'spam', status: 'open' })
  assert.equal(report.actionTaken, 'none')
  assert.equal(report.reportCount, 1)
  assert.equal(report.waitingHours, 0)
  const oldReport = toAdminContentReport({
    id: 2,
    target_type: 'job',
    target_id: 2,
    target_title: 'T',
    reason: 'spam',
    status: 'resolved',
    first_reported_at: '2020-01-01T00:00:00.000Z',
    report_count: '3',
  })
  assert.equal(oldReport.reportCount, 3)
  assert.ok(oldReport.waitingHours > 0)

  const business = toAdminBusiness({ id: 1, slug: 'b', name: 'B' })
  assert.equal(business.categoryId, '')
  assert.equal(business.cityId, '')
  assert.equal(business.isPublished, undefined)
  const businessFull = toAdminBusiness({ id: 2, slug: 'b', name: 'B', category_id: 3, city_id: 4, is_published: true })
  assert.equal(businessFull.categoryId, '3')
  assert.equal(businessFull.cityId, '4')

  const placement = toAdminPlacement({ code: 'c', label_fa: 'L', max_items: 1, is_active: true })
  assert.equal(placement.liveAds, 0)
  assert.equal(placement.totalAds, 0)
  assert.equal(placement.basePrice, null)
  assert.equal(placement.waiting, 0)

  const advertiser = toAdminAdvertiser({ id: 1, name: 'A' })
  assert.equal(advertiser.campaignCount, 0)
  assert.equal(advertiser.creativeCount, 0)
  assert.equal(advertiser.createdAt, null)

  const campaign = toAdminCampaign({ id: 1, advertiser_id: 2, name: 'C', status: 'draft' })
  assert.equal(campaign.budgetTotal, null)
  assert.equal(campaign.version, 1)
  assert.equal(campaign.endsInDays, null)
  const campaignFull = toAdminCampaign({
    id: 3,
    advertiser_id: 4,
    name: 'C',
    status: 'active',
    ends_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    budget_total: '99',
  })
  assert.equal(campaignFull.budgetTotal, 99)
  assert.ok(campaignFull.endsInDays >= 1)
})

test('toAdItem exposes only present creative fields', () => {
  const minimal = toAdItem({ id: 1, type: 'banner', target_url: null }, 'home-hero')
  assert.deepEqual(minimal, { id: '1', type: 'banner', placement: 'home-hero', targetUrl: null })

  const full = toAdItem(
    {
      id: 2,
      type: 'text_link',
      target_url: 'https://example.test',
      title: 'T',
      description: 'D',
      sponsor: 'S',
      image_url: '/i',
      image_width: 10,
      image_height: 20,
      cta_label: 'C',
    },
    'article-bottom',
  )
  assert.equal(full.type, 'text-link')
  assert.equal(full.title, 'T')
  assert.equal(full.description, 'D')
  assert.equal(full.sponsor, 'S')
  assert.equal(full.imageUrl, '/i')
  assert.equal(full.imageWidth, 10)
  assert.equal(full.imageHeight, 20)
  assert.equal(full.ctaLabel, 'C')

  const noImageDimensions = toAdItem(
    { id: 3, type: 'banner', image_url: '/i', image_width: null, image_height: null },
    'home-hero',
  )
  assert.equal(noImageDimensions.imageWidth, undefined)
  assert.equal(noImageDimensions.imageHeight, undefined)
})
