-- =============================================================================
-- Tillsammans — محتوای نمونه برای محیط توسعه (اختیاری)
-- اجرا:  npm run db:demo          (اسکریپت scripts/demo-content.js)
--
-- این فایل عمداً جدا از seed.sql است: seed.sql فقط داده مرجع دارد و در db:setup
-- اجرا می‌شود؛ محتوای واقعی از پنل ادمین/آگهی‌دهنده می‌آید. این فایل فقط برای
-- دیدن صفحه‌ها با داده واقعی در محیط توسعه است و در تولید اجرا نمی‌شود.
-- همه درج‌ها idempotent هستند (slug/نام تکراری دوباره ساخته نمی‌شود).
--
-- سه شکل ترجمهٔ سوئدی خبر عمداً در داده هست تا قاعدهٔ بند ۹.۶/۱۰ همیشه
-- قابل آزمایش باشد (نگاه کنید به newsLocale در فرانت‌اند):
--   * demo-work-permit-processing      → هر دو فیلد سوئدی (نسخهٔ /sv واقعی)
--   * demo-budget-labor-market         → هیچ‌کدام (فقط fa و x-default)
--   * demo-student-housing-queue       → فقط تیتر سوئدی (نیمه‌ترجمه)
--   * demo-skatteverket-registration   → فقط چکیدهٔ سوئدی + تیتر فاصله‌دار (نیمه‌ترجمه)
-- =============================================================================


-- -----------------------------------------------------------------------------
-- اخبار
-- -----------------------------------------------------------------------------
INSERT INTO news_articles
  (slug, category_id, source_id, source_url, title, summary, body,
   reading_time_minutes, status, published_at, title_sv, excerpt_sv)
SELECT v.slug, c.id, s.id, v.source_url, v.title, v.summary, v.body,
       v.reading_time, 'published', now() - v.age, v.title_sv, v.excerpt_sv
FROM (VALUES
  (
    'demo-work-permit-processing',
    'migration',
    'migrationsverket',
    'https://www.migrationsverket.se',
    'زمان بررسی پرونده‌های اقامت کاری در سوئد کوتاه‌تر شد',
    'اداره مهاجرت سوئد اعلام کرد میانگین زمان رسیدگی به پرونده‌های اقامت کاری کاهش یافته است؛ کارفرمایان باید مدارک را کامل‌تر ارسال کنند.',
    E'اداره مهاجرت سوئد (Migrationsverket) اعلام کرد میانگین زمان رسیدگی به پرونده‌های اقامت کاری در ماه‌های گذشته کاهش یافته است. این تغییر بیشتر به دلیل تکمیل سامانه دیجیتال و افزایش تعداد کارشناسان بررسی پرونده عنوان شده است.\n\nبر اساس این گزارش، پرونده‌هایی که همه مدارک کارفرما و کارمند را به‌صورت کامل و یک‌جا ارسال کرده‌اند، سریع‌تر بررسی می‌شوند. نقص مدارک همچنان یکی از مهم‌ترین دلایل طولانی شدن روند است.\n\nکارشناسان توصیه می‌کنند پیش از ارسال درخواست، شماره سازمانی کارفرما، قرارداد کار و اطلاعات بیمه بازبینی شود تا پرونده به مرحله «درخواست تکمیل مدارک» نرسد.',
    4,
    interval '3 hours',
    'Kortare handläggningstider för arbetstillstånd',
    'Migrationsverket uppger att handläggningstiderna för arbetstillstånd har kortats. Arbetsgivare uppmanas skicka in fullständiga handlingar.'
  ),
  (
    'demo-budget-labor-market',
    'economy',
    'svt',
    'https://www.svt.se',
    'بودجه سال آینده سوئد و اثر آن بر بازار کار',
    'بسته پیشنهادی بودجه با تمرکز بر آموزش بزرگسالان و مشاغل فصلی، بخشی از هزینه‌های شهرداری‌ها را جابه‌جا می‌کند.',
    E'دولت سوئد لایحه بودجه سال آینده را ارائه کرد. بخشی از این بسته به آموزش بزرگسالان، بازآموزی نیروی کار و پشتیبانی از مشاغل فصلی اختصاص دارد.\n\nبه گفته کارشناسان بازار کار، اثر اصلی این تغییرات در سطح شهرداری‌ها دیده می‌شود؛ جایی که بودجه خدمات و برنامه‌های اشتغال تعیین می‌شود.\n\nبرای کارجویان فارسی‌زبان، مهم‌ترین بخش، افزایش سهم دوره‌های زبان سوئدی حرفه‌ای و آموزش کوتاه‌مدت فنی است که شرط ورود به بسیاری از مشاغل خدماتی و صنعتی است.',
    3,
    interval '1 day',
    NULL,
    NULL
  ),
  (
    'demo-student-housing-queue',
    'society',
    'scb',
    'https://www.scb.se',
    'صف مسکن دانشجویی در شهرهای دانشگاهی سوئد طولانی‌تر شد',
    'آمار جدید نشان می‌دهد تقاضای مسکن دانشجویی در اوپسالا و لوند از عرضه پیشی گرفته است.',
    E'آمار تازه نشان می‌دهد شمار متقاضیان مسکن دانشجویی در شهرهای دانشگاهی سوئد افزایش یافته، در حالی که ساخت واحدهای جدید با سرعت کمتری پیش رفته است.\n\nدر اوپسالا و لوند، میانگین انتظار برای یک اتاق دانشجویی از چند ماه به بیش از یک سال رسیده است. بسیاری از دانشجویان جدید ناچار به اجاره اتاق دست‌دوم یا زندگی در شهرهای اطراف شده‌اند.\n\nانجمن‌های دانشجویی از شهرداری‌ها خواسته‌اند مجوز ساخت خوابگاه‌های کوچک‌مقیاس را سریع‌تر صادر کنند.',
    3,
    interval '2 days',
    -- نیمه‌ترجمه: تیتر سوئدی هست، چکیدهٔ سوئدی نیست → هیچ نسخهٔ /svی ساخته نمی‌شود.
    'Delvis svensk rubrik',
    NULL
  ),
  (
    'demo-skatteverket-registration',
    'rules',
    'skatteverket',
    'https://www.skatteverket.se',
    'چه زمانی باید در اداره مالیات سوئد ثبت‌نام کنید؟',
    'ثبت‌نام در Folkbokföring شرط گرفتن شماره شخصی، بیمه و بسیاری از خدمات شهرداری است.',
    E'هر کسی که قصد اقامت طولانی‌مدت در سوئد دارد باید در اداره مالیات (Skatteverket) ثبت‌نام کند. این ثبت‌نام پایه‌ی گرفتن شماره شخصی (personnummer) و دسترسی به خدمات درمانی و بانکی است.\n\nبرای ثبت‌نام معمولاً مدارک هویت، مجوز اقامت و مدرکی که نشان دهد در سوئد سکونت دارید لازم است. وقت قبلی از طریق سایت اداره مالیات گرفته می‌شود.\n\nپس از ثبت‌نام، تغییر آدرس و اطلاعات خانواده نیز باید در همان اداره به‌روزرسانی شود؛ بسیاری از خدمات شهرداری به همین داده وابسته است.',
    3,
    interval '5 days',
    -- نیمه‌ترجمه از سمت دیگر: تیتر سوئدی فقط فاصله است و چکیدهٔ سوئدی هم‌تنهایی
    -- کافی نیست → همان رفتار «بدون ترجمه».
    '   ',
    'Bara svensk sammanfattning'
  )
) AS v(slug, category_slug, source_slug, source_url, title, summary, body, reading_time, age, title_sv, excerpt_sv)
JOIN news_categories c ON c.slug = v.category_slug
LEFT JOIN news_sources s ON s.slug = v.source_slug
-- شکل ترجمهٔ سوئدی حالت قطعی داشته باشد: اجرای دوبارهٔ db:demo همان سه حالت را
-- برمی‌گرداند (حتی اگر کسی ردیف نمونه را دستی تغییر داده باشد).
ON CONFLICT (slug) DO UPDATE
  SET title_sv = EXCLUDED.title_sv,
      excerpt_sv = EXCLUDED.excerpt_sv;

-- خبر ویژهٔ صفحهٔ اصلی با کاور واقعی: کارت featured این تصویر را به‌عنوان
-- پس‌زمینهٔ کل قاب نشان می‌دهد (نه تصویر جداگانه بالای متن). فایل تصویر در
-- db/seed-media/demo-featured-news.jpg در مخزن است و scripts/demo-content.js
-- پیش از اجرای این SQL آن را با همین نام ثابت در پوشهٔ media کپی می‌کند؛ پس
-- اجرای استاندارد `npm run db:demo` بدون هیچ فایل موقت، صفحه را تکرارپذیر
-- می‌کند. تاریخ انتشار now() است تا در صفحهٔ اصلی «خبر ویژه» همان باشد.
INSERT INTO news_articles
  (slug, category_id, source_id, source_url, title, summary, body,
   cover_image_url, image_alt, reading_time_minutes, status, published_at)
SELECT
  'demo-featured-stockholm',
  c.id,
  s.id,
  'https://www.migrationsverket.se',
  'استکهلم در نور طلایی غروب؛ شهری روی آب',
  'گاملاستان، بندر و خط آسمان استکهلم زیر نور غروب — کاور تمام‌قاب کارت خبر ویژهٔ صفحهٔ اصلی.',
  E'نمای کلاسیک استکهلم از آب: خانه‌های تاریخی گاملاستان، قایق‌های بندر و خط آسمان شهر زیر نور غروب.

این خبر نمونه فقط برای دیدن کارت ویژهٔ صفحهٔ اصلی با تصویر واقعی در محیط توسعه است؛ تصویرش از فایل داخل مخزن (db/seed-media) می‌آید و از همان مسیر media پروژه سرو می‌شود.',
  '/api/media/news/d3a0b3e1-4f2f-4f6e-9f0a-8f0f0f0f0d3a.jpg',
  'نمای استکهلم روی آب در غروب',
  3,
  'published',
  now()
FROM news_categories c
JOIN news_sources s ON s.slug = 'migrationsverket'
WHERE c.slug = 'migration'
ON CONFLICT (slug) DO UPDATE
  SET cover_image_url = EXCLUDED.cover_image_url,
      image_alt = EXCLUDED.image_alt,
      published_at = now();

-- متن کامل سوئدی نمونه (همان متن مهاجرت ۰۲۹)؛ نسخهٔ /sv نمونه باید یک صفحهٔ
-- کامل باشد، نه تیتر سوئدی روی متن فارسی. فقط وقتی خالی است نوشته می‌شود تا
-- ویرایش دستی متن ترجمه با اجرای دوبارهٔ db:demo از بین نرود.
UPDATE news_articles
   SET body_sv = E'Migrationsverket uppger att den genomsnittliga handläggningstiden för arbetstillstånd har kortats under de senaste månaderna. Förändringen förklaras främst med det digitaliserade systemet och att fler handläggare granskar ärenden.\n\nEnligt rapporten går ärenden där arbetsgivaren och arbetstagaren skickat in alla handlingar komplett och samtidigt snabbare. Ofullständiga handlingar är fortfarande en av de vanligaste orsakerna till att handläggningen drar ut på tiden.\n\nSakkunniga rekommenderar att organisationnummer, anställningsavtal och försäkringsuppgifter kontrolleras innan ansökan skickas in, så att ärendet inte hamnar i steget »begäran om komplettering«.'
 WHERE slug = 'demo-work-permit-processing'
   AND (body_sv IS NULL OR btrim(body_sv) = '');


-- -----------------------------------------------------------------------------
-- آگهی‌های کاری
-- -----------------------------------------------------------------------------
INSERT INTO job_ads
  (slug, company_name, category_id, location_id, title, description,
   employment_type, salary_min, salary_max, salary_currency, salary_period,
   contact_email, status, published_at, expires_at)
SELECT v.slug, v.company_name, c.id, l.id, v.title, v.description,
       v.employment_type::employment_type, v.salary_min, v.salary_max, 'SEK',
       v.salary_period::salary_period, v.contact_email, 'active',
       now() - v.age, now() + interval '25 days'
FROM (VALUES
  (
    'demo-frontend-developer-stockholm',
    'Nordic Web Studio AB',
    'it',
    'stockholm',
    'برنامه‌نویس فرانت‌اند (React)',
    E'برای تیم محصول در استکهلم یک برنامه‌نویس فرانت‌اند با تجربه React و TypeScript می‌خواهیم.\n\nکار روزانه: توسعه رابط کاربری، همکاری با تیم طراحی و بازبینی کد. امکان دو روز دورکاری در هفته وجود دارد.',
    'full_time',
    45000,
    55000,
    'month',
    'jobs@example.se',
    interval '6 hours'
  ),
  (
    'demo-restaurant-evening-shift',
    'Restaurang Demo',
    'restaurant',
    'goteborg',
    'کارمند رستوران (شیفت عصر)',
    E'رستورانی در مرکز گوتنبرگ برای شیفت‌های عصر نیرو می‌خواهد. تجربه قبلی لازم نیست؛ آموزش داده می‌شود.\n\nدانستن زبان فارسی برای ارتباط با مشتریان یک مزیت است.',
    'part_time',
    180,
    200,
    'hour',
    'hr@example.se',
    interval '1 day'
  ),
  (
    'demo-transport-driver-malmo',
    'Skåne Logistik AB',
    'transport',
    'malmo',
    'راننده توزیع کالا',
    E'شرکت پخش کالا در مالمو راننده با گواهینامه معتبر سوئدی استخدام می‌کند. شیفت‌ها ثابت و مسیرها مشخص است.\n\nآشنایی با زبان سوئدی در حد مکالمه روزمره لازم است.',
    'full_time',
    32000,
    NULL,
    'month',
    'logistik@example.se',
    interval '2 days'
  )
) AS v(slug, company_name, category_slug, city_slug, title, description,
       employment_type, salary_min, salary_max, salary_period, contact_email, age)
JOIN job_categories c ON c.slug = v.category_slug
LEFT JOIN locations l ON l.slug = v.city_slug
ON CONFLICT (slug) DO NOTHING;


INSERT INTO job_ad_languages (job_ad_id, language_code, requirement)
SELECT j.id, v.code, v.requirement::language_requirement
FROM (VALUES
  ('demo-frontend-developer-stockholm', 'en', 'required'),
  ('demo-frontend-developer-stockholm', 'fa', 'preferred'),
  ('demo-restaurant-evening-shift',     'fa', 'required'),
  ('demo-restaurant-evening-shift',     'sv', 'preferred'),
  ('demo-transport-driver-malmo',       'sv', 'required')
) AS v(slug, code, requirement)
JOIN job_ads j ON j.slug = v.slug
ON CONFLICT (job_ad_id, language_code) DO NOTHING;


-- -----------------------------------------------------------------------------
-- آگهی‌های متفرقه
-- -----------------------------------------------------------------------------
INSERT INTO classified_ads
  (slug, category_id, location_id, title, description,
   price_amount, price_type, currency, attributes, contact_email,
   status, published_at, expires_at)
SELECT v.slug, c.id, l.id, v.title, v.description,
       v.price_amount, v.price_type::price_type, 'SEK', v.attributes::jsonb,
       v.contact_email, 'active', now() - v.age, now() + interval '25 days'
FROM (VALUES
  (
    'demo-two-room-apartment-stockholm',
    'housing',
    'stockholm',
    'آپارتمان دو اتاقه در حومه استکهلم',
    'آپارتمان ۵۸ متری، نزدیک مترو، اجاره یک‌ساله. مناسب زوج یا خانواده کوچک.',
    12500,
    'per_month',
    '{"rooms": 2, "size_sqm": 58, "floor": 2, "furnished": true, "contract_type": "اجاره"}',
    'housing@example.se',
    interval '4 hours'
  ),
  (
    'demo-used-sofa-goteborg',
    'market',
    'goteborg',
    'مبل سه‌نفره، در حد نو',
    'مبل پارچه‌ای سه‌نفره، دو سال استفاده، بدون پارگی. تحویل در محل.',
    2500,
    'fixed',
    '{"condition": "در حد نو", "brand": "IKEA", "warranty": false}',
    'market@example.se',
    interval '1 day'
  ),
  (
    'demo-persian-class-for-kids',
    'education',
    'uppsala',
    'کلاس زبان فارسی برای کودکان',
    'کلاس هفتگی فارسی برای کودکان ۶ تا ۱۰ سال، شنبه‌ها در اوپسالا. ظرفیت محدود.',
    800,
    'per_month',
    '{"start_date": "2026-01-17"}',
    'classes@example.se',
    interval '3 days'
  )
) AS v(slug, category_slug, city_slug, title, description, price_amount,
       price_type, attributes, contact_email, age)
JOIN classified_categories c ON c.slug = v.category_slug
LEFT JOIN locations l ON l.slug = v.city_slug
ON CONFLICT (slug) DO NOTHING;


-- -----------------------------------------------------------------------------
-- کسب‌وکارهای معرفی‌شده (دایرکتوری)
-- -----------------------------------------------------------------------------
INSERT INTO companies
  (slug, name, category_id, location_id, tagline, description, website_url,
   contact_email, is_verified, is_published, published_at)
SELECT v.slug, v.name, c.id, l.id, v.tagline, v.description, v.website_url,
       v.contact_email, v.is_verified, true, now() - v.age
FROM (VALUES
  (
    'demo-redovisning-stockholm',
    'Nordic Redovisning AB',
    'accounting',
    'stockholm',
    'حسابداری، اظهارنامه و مشاوره مالیاتی به فارسی و سوئدی',
    E'دفتر حسابداری Nordic Redovisning در مرکز استکهلم به شرکت‌های کوچک و متوسط ایرانی خدمات مالی ارائه می‌دهد. کار تیم شامل نگهداری حساب‌ها، تهیه اظهارنامه مالیاتی و مشاوره در انتخاب شکل حقوقی شرکت است.\n\nارتباط با مشتریان به فارسی و سوئدی انجام می‌شود و جلسه‌های مشاوره از راه دور هم امکان‌پذیر است. برای کسب‌وکارهای تازه‌تأسیس، بسته راه‌اندازی شامل ثبت شرکت و آشنایی با تعهدات گزارش‌دهی ارائه می‌شود.\n\nپیش از مراجعه، فهرست اسناد و مدارک مالی سال گذشته را آماده کنید تا جلسه اول به بررسی وضعیت فعلی اختصاص پیدا کند.',
    'https://example.se/nordic-redovisning',
    'info@example.se',
    true,
    interval '2 days'
  ),
  (
    'demo-restaurant-goteborg',
    'Restaurang Shabestan',
    'restaurant',
    'goteborg',
    'غذای ایرانی خانگی در مرکز گوتنبرگ',
    E'رستوران شبستان در نزدیکی ایستگاه مرکزی گوتنبرگ غذاهای ایرانی سرو می‌کند. منوی روزانه شامل خورش، کباب و گزینه‌های گیاهی است و سفارش بیرون‌بر هم پذیرفته می‌شود.\n\nفضای رستوران مناسب جمع‌های خانوادگی است و برای مناسبت‌ها امکان رزرو میز وجود دارد. کارکنان به فارسی و سوئدی پاسخ می‌دهند.\n\nساعت کاری در روزهای تعطیل تغییر می‌کند؛ پیش از رفتن، تلفن رستوران را بررسی کنید.',
    'https://example.se/shabestan',
    'restaurant@example.se',
    true,
    interval '5 days'
  ),
  (
    'demo-bygg-service-malmo',
    'Skåne Bygg & Service',
    'construction',
    'malmo',
    'بازسازی خانه، نقاشی و تعمیرات در مالمو و حومه',
    E'تیم Skåne Bygg & Service در مالمو بازسازی آشپزخانه و حمام، نقاشی ساختمان و تعمیرهای کوچک انجام می‌دهد. برآورد هزینه پیش از شروع کار و به‌صورت کتبی ارائه می‌شود.\n\nکارها با هماهنگی با انجمن ساختمان (bostadsrättsförening) انجام می‌شود و برای کارهای نیازمند مجوز، مشاوره لازم هم داده می‌شود.\n\nمحدوده فعالیت مالمو، لوند و هلسینگبورگ است.',
    'https://example.se/skane-bygg',
    'bygg@example.se',
    false,
    interval '9 days'
  ),
  (
    'demo-farsi-school-uppsala',
    'خانه فرهنگ فارسی اوپسالا',
    'education',
    'uppsala',
    'کلاس زبان فارسی و برنامه‌های فرهنگی برای کودکان و بزرگسالان',
    E'خانه فرهنگ فارسی اوپسالا کلاس‌های زبان فارسی برای کودکان ۶ تا ۱۴ سال و دوره‌های مکالمه برای بزرگسالان برگزار می‌کند. کلاس‌ها شنبه‌ها و بعدازظهرهای وسط هفته تشکیل می‌شوند.\n\nدر کنار آموزش زبان، کارگاه کتاب‌خوانی و برنامه‌های مناسبت‌های ایرانی هم برگزار می‌شود. ثبت‌نام هر ترم و با ظرفیت محدود است.\n\nبرای آشنایی با سطح کلاس‌ها و شهریه، از وب‌سایت مجموعه دیدن کنید.',
    'https://example.se/farsi-uppsala',
    'school@example.se',
    true,
    interval '14 days'
  )
) AS v(slug, name, category_slug, city_slug, tagline, description, website_url,
       contact_email, is_verified, age)
JOIN business_categories c ON c.slug = v.category_slug
LEFT JOIN locations l ON l.slug = v.city_slug
ON CONFLICT (slug) DO NOTHING;


-- -----------------------------------------------------------------------------
-- تبلیغات (کمپین نمونه + سه قالب مختلف تا هر سه رندرر فرانت دیده شود)
-- -----------------------------------------------------------------------------
INSERT INTO advertisers (name, contact_email, website_url)
SELECT 'Demo Annonsör AB', 'ads@example.se', 'https://example.se'
WHERE NOT EXISTS (SELECT 1 FROM advertisers WHERE name = 'Demo Annonsör AB');

INSERT INTO ad_campaigns (advertiser_id, name, status, starts_at, ends_at, budget_total)
SELECT a.id, 'کمپین نمونه پاییز', 'active', now() - interval '1 day',
       now() + interval '30 days', 5000
FROM advertisers a
WHERE a.name = 'Demo Annonsör AB'
  AND NOT EXISTS (SELECT 1 FROM ad_campaigns WHERE name = 'کمپین نمونه پاییز');

-- بنر (تصویر نمونه به‌صورت SVG درون‌خطی است تا در محیط توسعه بدون شبکه هم دیده شود)
INSERT INTO ad_creatives
  (campaign_id, type, title, sponsor, image_url, image_width, image_height,
   target_url, priority)
SELECT c.id, 'banner', 'تبلیغ نمونه — بالای صفحه اصلی', 'Demo Annonsör AB',
       'data:image/svg+xml;charset=utf-8,<svg xmlns="http://www.w3.org/2000/svg" width="970" height="250"><rect width="970" height="250" fill="%23eef2ff"/><rect x="40" y="70" width="300" height="26" rx="6" fill="%231e3a8a"/><rect x="40" y="118" width="520" height="16" rx="6" fill="%2393a4c4"/><rect x="40" y="152" width="420" height="16" rx="6" fill="%2393a4c4"/></svg>',
       970, 250, 'https://example.se/home-hero', 10
FROM ad_campaigns c
WHERE c.name = 'کمپین نمونه پاییز'
  AND NOT EXISTS (SELECT 1 FROM ad_creatives WHERE title = 'تبلیغ نمونه — بالای صفحه اصلی');

INSERT INTO ad_creatives
  (campaign_id, type, title, description, sponsor, target_url, cta_label, priority)
SELECT c.id, 'sponsored_card', 'خدمات حسابداری برای ایرانیان سوئد',
       'اظهارنامه، حسابداری شرکت و مشاوره مالیاتی به فارسی و سوئدی.',
       'Demo Redovisning AB', 'https://example.se/accounting', 'مشاهده خدمات', 5
FROM ad_campaigns c
WHERE c.name = 'کمپین نمونه پاییز'
  AND NOT EXISTS (SELECT 1 FROM ad_creatives WHERE title = 'خدمات حسابداری برای ایرانیان سوئد');

INSERT INTO ad_creatives
  (campaign_id, type, title, description, sponsor, target_url, cta_label, priority)
SELECT c.id, 'sponsored_card', 'بیمه خانه و خودرو در سوئد',
       'مقایسه و خرید بیمه با راهنمای فارسی؛ پاسخ به سؤال‌های رایج.',
       'Demo Försäkring', 'https://example.se/insurance', 'دریافت راهنما', 4
FROM ad_campaigns c
WHERE c.name = 'کمپین نمونه پاییز'
  AND NOT EXISTS (SELECT 1 FROM ad_creatives WHERE title = 'بیمه خانه و خودرو در سوئد');

INSERT INTO ad_creatives
  (campaign_id, type, title, sponsor, target_url, priority)
SELECT c.id, 'text_link', 'راهنمای خرید خانه در سوئد', 'Demo Fastighet',
       'https://example.se/housing-guide', 3
FROM ad_campaigns c
WHERE c.name = 'کمپین نمونه پاییز'
  AND NOT EXISTS (SELECT 1 FROM ad_creatives WHERE title = 'راهنمای خرید خانه در سوئد');

-- اتصال هر آگهی به جایگاه خودش
INSERT INTO ad_creative_placements (creative_id, placement_id, weight)
SELECT cr.id, p.id, 1
FROM ad_creatives cr
JOIN ad_placements p ON p.code = 'home-hero'
WHERE cr.title = 'تبلیغ نمونه — بالای صفحه اصلی'
ON CONFLICT (creative_id, placement_id) DO NOTHING;

-- کارت‌های هم‌شکل محتوا (sponsored_card) فقط در «پایان خبر» جایگاه فعال دارند
-- (migration 044)؛ جایگاه‌های «میان فهرست» بازنشسته مانده‌اند. این نمونه‌ها در
-- پنل می‌مانند و به‌صورت پیش‌فرض به جایگاهی وصل نمی‌شوند.

INSERT INTO ad_creative_placements (creative_id, placement_id, weight)
SELECT cr.id, p.id, 1
FROM ad_creatives cr
JOIN ad_placements p ON p.code = 'article-bottom'
WHERE cr.title = 'راهنمای خرید خانه در سوئد'
ON CONFLICT (creative_id, placement_id) DO NOTHING;

-- -----------------------------------------------------------------------------
-- کسب‌وکارهای دایرکتوری
-- -----------------------------------------------------------------------------
-- ۱۲۰ پروفایل نمونه تا فهرست ۲۰/۵۰ و پیمایش چندصفحه‌ای با داده واقعی دیده شود.
-- slug ثابت `demo-biz-NNN` است و اجرای دوباره ردیف تکراری نمی‌سازد.
INSERT INTO companies
  (slug, name, tagline, description, category_id, location_id, website_url,
   contact_email, is_published, is_verified, published_at)
SELECT
  'demo-biz-' || lpad(n::text, 3, '0'),
  'کسب‌وکار نمونه ' || n,
  (CASE WHEN n % 5 = 0 THEN 'رستوران و کافه' ELSE 'خدمات و فروشگاه' END) || ' نمونه ' || n,
  'معرفی کامل کسب‌وکار نمونه شماره ' || n || '؛ ' ||
    (CASE WHEN n % 5 = 0 THEN 'رستوران ایرانی' ELSE 'فروشگاه و خدمات' END) ||
    ' در سوئد با پشتیبانی فارسی و ساعات کاری منعطف. ' ||
    repeat('متن نمونه برای آزمون نمایش معرفی کامل. ', 6),
  (SELECT id FROM business_categories ORDER BY sort_order, id LIMIT 1 OFFSET (n % 4)),
  (SELECT id FROM locations ORDER BY sort_order, id LIMIT 1 OFFSET (n % 10)),
  'https://example.se/biz/' || n,
  'demo-biz-' || n || '@example.se',
  true,
  n % 4 = 0,
  now() - (n * interval '37 minutes')
FROM generate_series(1, 120) AS n
ON CONFLICT (slug) DO NOTHING;
