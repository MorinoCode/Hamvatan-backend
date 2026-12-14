-- =============================================================================
-- Tillsammans — داده مرجع (Reference Data)
-- اجرا بعد از schema.sql:  psql -d tillsamans -f seed.sql
--
-- توجه: این فایل «محتوا» نیست؛ فقط داده مرجع/ساختاری است (شهر، دسته، جایگاه).
-- هیچ خبر، آگهی یا تبلیغی اینجا درج نمی‌شود (طبق قاعده پروژه).
-- همه درج‌ها idempotent هستند و اجرای دوباره خطا نمی‌دهد.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- شهرها
-- -----------------------------------------------------------------------------
INSERT INTO locations (slug, name_fa, name_sv, county, sort_order) VALUES
  ('stockholm', 'استکهلم',  'Stockholm',  'Stockholms län', 1),
  ('goteborg',  'گوتنبرگ',  'Göteborg',   'Västra Götalands län', 2),
  ('malmo',     'مالمو',    'Malmö',      'Skåne län', 3),
  ('uppsala',   'اوپسالا',  'Uppsala',    'Uppsala län', 4),
  ('vasteras',  'وستروس',   'Västerås',   'Västmanlands län', 5),
  ('orebro',    'اوره‌برو',  'Örebro',     'Örebro län', 6),
  ('linkoping', 'لینشوپینگ', 'Linköping', 'Östergötlands län', 7),
  ('helsingborg','هلسینگبورگ','Helsingborg','Skåne län', 8),
  ('jonkoping', 'یونشوپینگ', 'Jönköping', 'Jönköpings län', 9),
  ('norrkoping','نورکوپینگ', 'Norrköping', 'Östergötlands län', 10)
ON CONFLICT (slug) DO NOTHING;


-- -----------------------------------------------------------------------------
-- دسته‌بندی اخبار
-- -----------------------------------------------------------------------------
INSERT INTO news_categories (slug, name_fa, sort_order) VALUES
  ('migration', 'مهاجرت و اقامت', 1),
  ('rules',     'قوانین و مقررات', 2),
  ('economy',   'اقتصاد و بازار کار', 3),
  ('society',   'جامعه و رویدادها', 4),
  ('guides',    'راهنمای زندگی در سوئد', 5)
ON CONFLICT (slug) DO NOTHING;


-- -----------------------------------------------------------------------------
-- دسته‌بندی مشاغل
-- -----------------------------------------------------------------------------
INSERT INTO job_categories (slug, name_fa, sort_order) VALUES
  ('it',           'IT و برنامه‌نویسی', 1),
  ('sales',        'فروش و بازاریابی', 2),
  ('restaurant',   'رستوران و کافه', 3),
  ('construction', 'ساختمان و تعمیرات', 4),
  ('transport',    'حمل‌ونقل', 5),
  ('finance',      'حسابداری و مالی', 6),
  ('health',       'بهداشت و مراقبت', 7),
  ('education',    'آموزش', 8),
  ('office',       'اداری', 9)
ON CONFLICT (slug) DO NOTHING;


-- -----------------------------------------------------------------------------
-- زبان‌ها
-- -----------------------------------------------------------------------------
INSERT INTO languages (code, name_fa) VALUES
  ('fa', 'فارسی'),
  ('sv', 'سوئدی'),
  ('en', 'انگلیسی'),
  ('ar', 'عربی'),
  ('ku', 'کردی')
ON CONFLICT (code) DO NOTHING;


-- -----------------------------------------------------------------------------
-- منابع خبر (نمونه‌های رسمی؛ بقیه از پنل ادمین اضافه می‌شود)
-- -----------------------------------------------------------------------------
INSERT INTO news_sources (slug, name, website_url, kind) VALUES
  ('migrationsverket', 'Migrationsverket', 'https://www.migrationsverket.se', 'government'),
  ('scb',              'SCB',              'https://www.scb.se',              'government'),
  ('skatteverket',     'Skatteverket',     'https://www.skatteverket.se',     'government'),
  ('arbetsformedlingen','Arbetsförmedlingen','https://arbetsformedlingen.se', 'government'),
  ('svt',              'SVT',              'https://www.svt.se',              'media')
ON CONFLICT (slug) DO NOTHING;


-- -----------------------------------------------------------------------------
-- دسته‌بندی آگهی‌های متفرقه
-- -----------------------------------------------------------------------------
INSERT INTO classified_categories (slug, name_fa, sort_order) VALUES
  ('housing',    'مسکن', 1),
  ('market',     'خرید و فروش', 2),
  ('services',   'خدمات', 3),
  ('education',  'آموزش و کلاس', 4),
  ('events',     'رویداد و دورهمی', 5),
  ('lost-found', 'گمشده / پیدا‌شده', 6),
  ('other',      'سایر', 7)
ON CONFLICT (slug) DO NOTHING;


-- -----------------------------------------------------------------------------
-- فیلدهای اختصاصی هر دسته (این تعریف‌ها در پنل ادمین قابل ویرایش‌اند)
-- -----------------------------------------------------------------------------

-- مسکن
INSERT INTO classified_category_fields
  (category_id, key, label_fa, field_type, unit, is_required, is_filterable, options, sort_order)
SELECT c.id, f.key, f.label_fa, f.field_type::classified_field_type, f.unit,
       f.is_required, f.is_filterable, f.options::jsonb, f.sort_order
FROM classified_categories c
CROSS JOIN (VALUES
  ('rooms',         'تعداد اتاق',      'number',  NULL,          true,  true,  NULL, 1),
  ('size_sqm',      'متراژ',           'number',  'متر مربع',     true,  true,  NULL, 2),
  ('floor',         'طبقه',            'number',  NULL,          false, false, NULL, 3),
  ('furnished',     'مبله',            'boolean', NULL,          false, true,  NULL, 4),
  ('contract_type', 'نوع قرارداد',      'select',  NULL,          false, true,
     '["اجاره","خرید","هم‌خانه","اتاق"]', 5)
) AS f(key, label_fa, field_type, unit, is_required, is_filterable, options, sort_order)
WHERE c.slug = 'housing'
ON CONFLICT (category_id, key) DO NOTHING;

-- خرید و فروش
INSERT INTO classified_category_fields
  (category_id, key, label_fa, field_type, unit, is_required, is_filterable, options, sort_order)
SELECT c.id, f.key, f.label_fa, f.field_type::classified_field_type, f.unit,
       f.is_required, f.is_filterable, f.options::jsonb, f.sort_order
FROM classified_categories c
CROSS JOIN (VALUES
  ('condition', 'وضعیت',   'select', NULL, true,  true, '["نو","در حد نو","کارکرده"]', 1),
  ('brand',     'برند',    'text',   NULL, false, true, NULL, 2),
  ('warranty',  'گارانتی', 'boolean',NULL, false, false, NULL, 3)
) AS f(key, label_fa, field_type, unit, is_required, is_filterable, options, sort_order)
WHERE c.slug = 'market'
ON CONFLICT (category_id, key) DO NOTHING;

-- خدمات
INSERT INTO classified_category_fields
  (category_id, key, label_fa, field_type, unit, is_required, is_filterable, options, sort_order)
SELECT c.id, f.key, f.label_fa, f.field_type::classified_field_type, f.unit,
       f.is_required, f.is_filterable, f.options::jsonb, f.sort_order
FROM classified_categories c
CROSS JOIN (VALUES
  ('service_area', 'محدوده خدمات', 'text',    NULL, true,  true,  NULL, 1),
  ('home_visit',   'مراجعه در محل', 'boolean', NULL, false, true,  NULL, 2),
  ('start_date',   'تاریخ شروع',    'date',    NULL, false, false, NULL, 3)
) AS f(key, label_fa, field_type, unit, is_required, is_filterable, options, sort_order)
WHERE c.slug = 'services'
ON CONFLICT (category_id, key) DO NOTHING;


-- -----------------------------------------------------------------------------
-- دسته‌بندی کسب‌وکارها (دایرکتوری معرفی)
-- -----------------------------------------------------------------------------
INSERT INTO business_categories (slug, name_fa, sort_order) VALUES
  ('accounting',   'حسابداری و مالی', 1),
  ('restaurant',   'رستوران و کافه', 2),
  ('construction', 'ساختمان و تعمیرات', 3),
  ('education',    'آموزش و زبان', 4),
  ('health',       'بهداشت و درمان', 5),
  ('beauty',       'زیبایی و آرایش', 6),
  ('transport',    'حمل‌ونقل', 7),
  ('it',           'IT و دیجیتال', 8),
  ('retail',       'خرید و فروش', 9),
  ('other',        'سایر خدمات', 10)
ON CONFLICT (slug) DO NOTHING;


-- -----------------------------------------------------------------------------
-- جایگاه‌های تبلیغاتی (باید با PLACEMENT در فرانت‌اند یکی باشد)
-- -----------------------------------------------------------------------------
INSERT INTO ad_placements (code, label_fa, max_items) VALUES
  ('news-top',          'بنر بالای فهرست اخبار', 1),
  ('article-top',       'بنر بالای صفحه خبر', 1),
  ('jobs-top',          'بنر بالای فهرست آگهی‌های کاری', 1),
  ('job-top',           'بنر بالای صفحه آگهی کاری', 1),
  ('classifieds-top',   'بنر بالای فهرست آگهی‌های متفرقه', 1),
  ('classified-top',    'بنر بالای صفحه آگهی متفرقه', 1),
  ('businesses-top',    'بنر بالای فهرست کسب‌وکارها', 1),
  ('businesses-bottom', 'بنر پایین فهرست کسب‌وکارها', 1),
  ('news-bottom',       'بنر پایین فهرست اخبار', 1),
  ('jobs-bottom',       'بنر پایین فهرست آگهی‌های کاری', 1),
  ('classifieds-bottom','بنر پایین فهرست آگهی‌های متفرقه', 1),
  ('business-top',      'بنر بالای پروفایل کسب‌وکار', 1),
  ('advertise-top',     'بنر بالای صفحه درخواست تبلیغات', 1),
  ('status-top',        'بنر بالای صفحه وضعیت درخواست تبلیغ', 1),
  ('listing-status-top','بنر بالای صفحه وضعیت آگهی', 1),
  ('home-hero',         'بیلبورد صفحه اصلی', 1),
  ('article-bottom',    'پایان خبر', 1),
  ('news-infeed',       'کارت میان فهرست اخبار', 1),
  ('classifieds-infeed','کارت میان فهرست آگهی‌های متفرقه', 1)
ON CONFLICT (code) DO NOTHING;
