// قرارداد payload پنل ↔ بک‌اند برای همهٔ دامنه‌های محتوایی.
//
// یک نقطه برای fixture هر پنج دامنه:
//   • صف درخواست‌های آگهی
//   • خبر، آگهی کاری، کسب‌وکار، آگهی متفرقه
//
// هر دامنه دو چیز را نگه می‌دارد:
//   • labels — نگاشت برچسب فیلد برای خلاصهٔ FormAlert؛ باید با
//     adminpanel/src/lib/fieldLabels.ts یکی باشد و تست پنل همین را می‌سنجد.
//   • cases  — ورودی خام فرم (`form`) و بدنهٔ دقیقی که سرویس پنل می‌سازد (`body`).
//     backend/test/domainPayloadContract.test.mjs همین `body` را روی سرور اجرا
//     می‌کند و adminpanel/test خروجی build*Payload(form) را با آن مقایسه می‌کند.
//
// انگیزه: باگ «۴۲۲ بدون فیلد» فقط با کلیک انسانی پیدا شد و اختلاف «رشتهٔ خالی به
// جای null» در بدنهٔ پنل تا وقتی تست دوطرفه نبود دیده نمی‌شد.
// فیلدهای مشترک همهٔ اسکیماها؛ یک‌جا تعریف می‌شوند تا در هر دامنه تکرار نشوند.
export const COMMON_FIELD_LABELS = {
  status: 'وضعیت',
  version: 'نسخه',
}

// مقادیری که تست بک‌اند با شناسه/اسلاگ واقعی همان اجرا عوض می‌کند.
export const FIXTURE_TOKENS = {
  newsCategory: '__NEWS_CATEGORY__',
  jobCategory: '__JOB_CATEGORY__',
  classifiedCategory: '__CLASSIFIED_CATEGORY__',
  businessCategoryId: '__BUSINESS_CATEGORY_ID__',
}

const NEWS_FIELD_LABELS = {
  title: 'عنوان خبر',
  slug: 'نشانی خبر',
  categorySlug: 'دسته خبر',
  sourceSlug: 'منبع خبر',
  sourceUrl: 'نشانی منبع',
  summary: 'خلاصه',
  body: 'متن خبر',
  coverImageUrl: 'تصویر کاور',
  imageAlt: 'متن جانشین تصویر',
  readingTime: 'زمان مطالعه',
  publishedAt: 'زمان انتشار',
  isPublished: 'انتشار',
  ...COMMON_FIELD_LABELS,
}

const JOB_FIELD_LABELS = {
  title: 'عنوان آگهی',
  slug: 'نشانی آگهی',
  categorySlug: 'دسته شغلی',
  citySlug: 'شهر',
  employmentType: 'نوع همکاری',
  companyName: 'نام شرکت',
  description: 'شرح شغل',
  salaryMin: 'حداقل حقوق',
  salaryMax: 'حداکثر حقوق',
  salaryCurrency: 'کد ارز',
  salaryPeriod: 'دورهٔ پرداخت',
  contactEmail: 'ایمیل تماس',
  contactPhone: 'تلفن تماس',
  applyUrl: 'نشانی درخواست',
  isRemote: 'دورکاری',
  publishedAt: 'زمان انتشار',
  expiresAt: 'انقضای آگهی',
  ...COMMON_FIELD_LABELS,
}

const BUSINESS_FIELD_LABELS = {
  name: 'نام کسب‌وکار',
  slug: 'نشانی کسب‌وکار',
  categoryId: 'دسته کسب‌وکار',
  cityId: 'شهر',
  tagline: 'شعار',
  description: 'توضیحات',
  contactEmail: 'ایمیل تماس',
  contactPhone: 'تلفن تماس',
  websiteUrl: 'نشانی وب‌سایت',
  logoUrl: 'لوگو',
  isPublished: 'انتشار',
  ...COMMON_FIELD_LABELS,
}

const CLASSIFIED_FIELD_LABELS = {
  title: 'عنوان آگهی',
  slug: 'نشانی آگهی',
  categorySlug: 'دسته آگهی',
  citySlug: 'شهر',
  description: 'توضیحات',
  priceType: 'نوع قیمت',
  priceAmount: 'قیمت',
  currency: 'کد ارز',
  contactName: 'نام تماس',
  contactEmail: 'ایمیل تماس',
  contactPhone: 'تلفن تماس',
  publishedAt: 'زمان انتشار',
  expiresAt: 'انقضای آگهی',
  ...COMMON_FIELD_LABELS,
}

// ورودی خام فرم پنل برای خبر: همان stateهایی که NewsFormModal می‌خواند.
const newsForm = {
  title: 'خبر قرارداد آزمون',
  slug: '',
  categorySlug: FIXTURE_TOKENS.newsCategory,
  sourceSlug: '',
  sourceUrl: '',
  summary: '',
  titleSv: '',
  excerptSv: '',
  bodySv: '',
  body: 'متن خبر آزمایشی برای قرارداد payload پنل.',
  coverImageUrl: '',
  imageAlt: '',
  readingTime: '',
  status: 'draft',
  publishedAt: '',
}

const newsBody = {
  title: 'خبر قرارداد آزمون',
  slug: '',
  categorySlug: FIXTURE_TOKENS.newsCategory,
  sourceSlug: null,
  sourceUrl: null,
  summary: '',
  titleSv: null,
  excerptSv: null,
  bodySv: null,
  body: 'متن خبر آزمایشی برای قرارداد payload پنل.',
  coverImageUrl: null,
  imageAlt: null,
  readingTime: null,
  status: 'draft',
  publishedAt: null,
}

const jobForm = {
  title: 'آگهی قرارداد آزمون',
  slug: '',
  categorySlug: FIXTURE_TOKENS.jobCategory,
  citySlug: '',
  employmentType: 'full-time',
  companyName: 'شرکت آزمون',
  description: 'توضیحات کامل آگهی کاری برای قرارداد payload.',
  isRemote: false,
  salaryMin: '',
  salaryMax: '',
  salaryCurrency: 'sek',
  salaryPeriod: '',
  contactEmail: '',
  contactPhone: '',
  applyUrl: '',
  status: 'draft',
  publishedAt: '',
  expiresAt: '',
}

const jobBody = {
  title: 'آگهی قرارداد آزمون',
  slug: '',
  categorySlug: FIXTURE_TOKENS.jobCategory,
  citySlug: null,
  employmentType: 'full-time',
  companyName: 'شرکت آزمون',
  description: 'توضیحات کامل آگهی کاری برای قرارداد payload.',
  isRemote: false,
  salaryMin: null,
  salaryMax: null,
  salaryCurrency: 'SEK',
  salaryPeriod: null,
  contactEmail: null,
  contactPhone: null,
  applyUrl: null,
  status: 'draft',
  publishedAt: null,
  expiresAt: null,
}

const businessForm = {
  name: 'کسب‌وکار قرارداد آزمون',
  slug: 'contract-business',
  categoryId: FIXTURE_TOKENS.businessCategoryId,
  cityId: '',
  tagline: '',
  description: '',
  contactEmail: '',
  contactPhone: '',
  websiteUrl: '',
  logoUrl: '',
  isPublished: false,
}

const businessBody = {
  name: 'کسب‌وکار قرارداد آزمون',
  slug: 'contract-business',
  categoryId: FIXTURE_TOKENS.businessCategoryId,
  cityId: null,
  tagline: '',
  description: '',
  contactEmail: null,
  contactPhone: null,
  websiteUrl: null,
  logoUrl: null,
  isPublished: false,
}

const classifiedForm = {
  title: 'آگهی متفرقه قرارداد آزمون',
  slug: '',
  categorySlug: FIXTURE_TOKENS.classifiedCategory,
  citySlug: '',
  description: 'توضیحات کامل آگهی متفرقه برای قرارداد payload.',
  priceType: 'negotiable',
  priceAmount: '',
  currency: 'sek',
  contactName: '',
  contactEmail: '',
  contactPhone: '',
  status: 'draft',
  publishedAt: '',
  expiresAt: '',
}

const classifiedBody = {
  title: 'آگهی متفرقه قرارداد آزمون',
  slug: '',
  categorySlug: FIXTURE_TOKENS.classifiedCategory,
  citySlug: null,
  description: 'توضیحات کامل آگهی متفرقه برای قرارداد payload.',
  priceType: 'negotiable',
  priceAmount: null,
  currency: 'SEK',
  contactName: null,
  contactEmail: null,
  contactPhone: null,
  status: 'draft',
  publishedAt: null,
  expiresAt: null,
}

// ── صف درخواست‌های آگهی ────────────────────────────────────────────────────────
/** جای مقداری که در تست با version واقعی ردیف عوض می‌شود. */
export const VERSION_PLACEHOLDER = 1

const adRequestPayloadCases = [
  {
    name: 'رد با یادداشت خالی و دلیل',
    method: 'POST',
    path: '/reject',
    body: { note: null, reason: 'incomplete' },
    panel: { service: 'rejectAdRequest', args: [null, 'incomplete'] },
  },
  {
    name: 'رد با یادداشت و بدون دلیل',
    method: 'POST',
    path: '/reject',
    body: { note: 'برای بررسی، تصویر با اندازهٔ بزرگ‌تر لازم است.' },
    panel: { service: 'rejectAdRequest', args: ['برای بررسی، تصویر با اندازهٔ بزرگ‌تر لازم است.'] },
  },
  {
    name: 'درخواست اطلاعات بیشتر',
    method: 'POST',
    path: '/needs-info',
    body: { note: 'لطفاً اندازهٔ تصویر و نشانی مقصد آگهی را بفرستید.' },
    panel: {
      service: 'needsInfoAdRequest',
      args: ['لطفاً اندازهٔ تصویر و نشانی مقصد آگهی را بفرستید.'],
    },
  },
  {
    name: 'ویرایش محتوا با فیلدهای تهی',
    method: 'PATCH',
    path: '/content',
    needsVersion: true,
    body: {
      advertiserName: 'پنل آزمون قرارداد',
      contactName: 'کاربر آزمون',
      contactEmail: null,
      contactPhone: '+46700000000',
      // فرم پنل این چهار فیلد را همیشه به‌صورت رشته می‌فرستد (خالی = '').
      message: '',
      placementCode: 'jobs-bottom',
      type: 'banner',
      title: 'آگهی آزمون قرارداد',
      description: '',
      sponsor: '',
      imageUrl: null,
      imageWidth: null,
      imageHeight: null,
      targetUrl: 'https://example.test/contract',
      ctaLabel: '',
      version: VERSION_PLACEHOLDER,
    },
    panel: { service: 'updateAdRequestContent', args: [] },
  },
  {
    name: 'ویرایش متادیتا با واگذاری برداشته‌شده',
    method: 'PATCH',
    path: '/meta',
    needsVersion: true,
    body: { assignedTo: null, internalNote: '', version: VERSION_PLACEHOLDER },
    panel: { service: 'updateAdRequestMeta', args: [] },
  },
  {
    name: 'تأیید با دکمهٔ خالی فرم',
    method: 'POST',
    path: '/approve',
    approves: true,
    body: { durationDays: 7, replaceCreativeId: null, agreedAmount: null },
    panel: { service: 'approveAdRequest', args: [] },
  },
]

export const payloadDomains = [
  {
    key: 'adRequests',
    label: 'صف درخواست‌های آگهی',
    // برچسب فیلدی این صفحه نگاشت مستقل ندارد؛ خطاها inline هستند و خلاصه از
    // fieldErrors پنل تغذیه می‌شود. برای یکدستی، دامنه در فهرست می‌ماند.
    labels: null,
    builder: null,
    table: null,
    cases: adRequestPayloadCases,
  },
  {
    key: 'news',
    label: 'خبر',
    labels: NEWS_FIELD_LABELS,
    builder: 'buildNewsPayload',
    table: 'news_articles',
    cases: [
      {
        name: 'ایجاد پیش‌نویس با همهٔ فیلدهای اختیاری تهی (null)',
        method: 'POST',
        path: '/admin/news',
        expect: 201,
        create: true,
        expectStatus: 'draft',
        form: newsForm,
        body: newsBody,
      },
      {
        name: 'ویرایش با پاک‌کردن خلاصهٔ سوئدی و زمان مطالعه',
        method: 'PATCH',
        path: '/admin/news/:id',
        expect: 200,
        useCreated: true,
        form: newsForm,
        body: newsBody,
      },
    ],
  },
  {
    key: 'jobs',
    label: 'آگهی کاری',
    labels: JOB_FIELD_LABELS,
    builder: 'buildJobPayload',
    table: 'job_ads',
    cases: [
      {
        name: 'ایجاد پیش‌نویس با حقوق/تماس/شهر تهی (null)',
        method: 'POST',
        path: '/admin/jobs',
        expect: 201,
        create: true,
        expectStatus: 'draft',
        form: jobForm,
        body: jobBody,
      },
      {
        name: 'ویرایش پیش‌نویس بدون اطلاعات تماس',
        method: 'PATCH',
        path: '/admin/jobs/:id',
        expect: 200,
        useCreated: true,
        form: jobForm,
        body: jobBody,
      },
    ],
  },
  {
    key: 'businesses',
    label: 'کسب‌وکار',
    labels: BUSINESS_FIELD_LABELS,
    builder: 'buildBusinessPayload',
    table: 'companies',
    cases: [
      {
        name: 'ایجاد منتشرنشده با شهر/تماس/شعار تهی',
        method: 'POST',
        path: '/admin/businesses',
        expect: 201,
        create: true,
        // پاسخ کسب‌وکار «status» ندارد؛ وضعیت با isPublished می‌آید.
        expectPublished: false,
        form: businessForm,
        body: businessBody,
      },
      {
        name: 'ویرایش منتشرنشده با پاک‌کردن تماس‌ها',
        method: 'PATCH',
        path: '/admin/businesses/:id',
        expect: 200,
        useCreated: true,
        form: businessForm,
        body: businessBody,
      },
    ],
  },
  {
    key: 'classifieds',
    label: 'آگهی متفرقه',
    labels: CLASSIFIED_FIELD_LABELS,
    builder: 'buildClassifiedPayload',
    table: 'classified_ads',
    cases: [
      {
        name: 'ایجاد پیش‌نویس با قیمت/تماس/شهر تهی (null)',
        method: 'POST',
        path: '/admin/classifieds',
        expect: 201,
        create: true,
        expectStatus: 'draft',
        form: classifiedForm,
        body: classifiedBody,
      },
      {
        name: 'ویرایش پیش‌نویس و پاک‌کردن اطلاعات تماس',
        method: 'PATCH',
        path: '/admin/classifieds/:id',
        expect: 200,
        useCreated: true,
        form: classifiedForm,
        body: classifiedBody,
      },
    ],
  },
]

export { NEWS_FIELD_LABELS, JOB_FIELD_LABELS, BUSINESS_FIELD_LABELS, CLASSIFIED_FIELD_LABELS }

export default payloadDomains
