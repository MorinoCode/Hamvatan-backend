-- =============================================================================
-- ۰۵۴) فیلدهای سئو در جدول/ویوهای عمومی
-- -----------------------------------------------------------------------------
-- ۱) افزودن نام سوئدی دسته‌بندی اخبار (name_sv) و پرکردن دسته‌های پیش‌فرض
-- ۲) افزودن category_name_sv به انتهای ویو published_news
--    (فهرست صریح مطابق ۰۳۲؛ ستون‌های مهاجرت ۰۵۲ هنوز در این ویو نیستند)
-- ۳) افزودن updated_at به انتهای ویو published_businesses برای lastmod واقعی
-- ۴) افزودن company_website_url، city_name_sv و city_county به انتهای active_job_ads
--    (is_remote از قبل داخل j.* در این ویو وجود دارد)
-- =============================================================================

ALTER TABLE news_categories
  ADD COLUMN IF NOT EXISTS name_sv text;

UPDATE news_categories
   SET name_sv = CASE slug
     WHEN 'sweden'    THEN 'Sverige'
     WHEN 'rules'     THEN 'Lagar & Regler'
     WHEN 'migration' THEN 'Migration & Uppehållstillstånd'
     WHEN 'economy'   THEN 'Ekonomi & Arbete'
     WHEN 'society'   THEN 'Samhälle'
     WHEN 'guides'    THEN 'Guider'
     ELSE name_sv
   END
 WHERE slug IN ('sweden', 'rules', 'migration', 'economy', 'society', 'guides')
   AND (name_sv IS NULL OR btrim(name_sv) = '');

CREATE OR REPLACE VIEW published_news AS
SELECT a.id,
       a.slug,
       a.category_id,
       a.source_id,
       a.source_url,
       a.title,
       a.summary,
       a.body,
       a.cover_image_url,
       a.image_alt,
       a.reading_time_minutes,
       a.status,
       a.published_at,
       a.created_at,
       a.updated_at,
       a.view_count,
       a.search_vector,
       a.title_sv,
       a.excerpt_sv,
       a.body_sv,
       c.slug AS category_slug,
       c.name_fa AS category_name,
       c.name_sv AS category_name_sv
FROM news_articles a
JOIN news_categories c ON c.id = a.category_id
WHERE a.status = 'published' AND a.published_at <= now();

CREATE OR REPLACE VIEW published_businesses AS
SELECT co.id, co.slug, co.name, co.tagline, co.description,
       co.website_url, co.logo_url, co.contact_email, co.contact_phone,
       co.is_verified, co.published_at, co.created_at,
       c.slug AS category_slug, c.name_fa AS category_name,
       l.slug AS city_slug, l.name_fa AS city_name,
       co.search_vector,
       co.updated_at
FROM companies co
LEFT JOIN business_categories c ON c.id = co.category_id
LEFT JOIN locations l ON l.id = co.location_id
WHERE co.is_published
  AND (co.published_at IS NULL OR co.published_at <= now());

CREATE OR REPLACE VIEW active_job_ads AS
SELECT j.*,
       coalesce(co.name, j.company_name) AS company_display_name,
       co.logo_url AS company_logo_url,
       co.website_url AS company_website_url,
       l.name_sv AS city_name_sv,
       l.county AS city_county
FROM job_ads j
LEFT JOIN companies co ON co.id = j.company_id
LEFT JOIN locations l ON l.id = j.location_id
WHERE j.status = 'active'
  AND j.published_at <= now()
  AND (j.expires_at IS NULL OR j.expires_at > now());
