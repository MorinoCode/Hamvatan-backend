-- =============================================================================
-- جست‌وجوی کسب‌وکارها: ستون tsvector مثل اخبار/آگهی کاری/آگهی متفرقه
-- =============================================================================
-- تا پیش از این، دایرکتوری فقط با شباهت trigram روی نام/تگ‌لاین و ILIKE کار
-- می‌کرد؛ نتیجه این بود که جست‌وجوی «خدمات» در متن معرفی با پیشوند و ترتیب
-- ارتباطی مثل سه فهرست دیگر نمی‌شد و امتیازدهی هم فرمول جداگانه داشت
-- (`similarityScore` در lib/search.js). این ستون همان قرارداد را یکدست می‌کند.
--
-- وزن‌دهی عمداً ساده است (`simple` نه `persian/swedish`): محتوا ترکیبی
-- فارسی/سوئدی است و دیکشنری تک‌زبانه نصف واژه‌ها را از دست می‌دهد؛ پس مثل
-- سه فهرست دیگر، توکن‌سازی پیشوندی سمت lib/search.js انجام می‌شود.
--
-- ایندکس trgm مهاجرت ۰۲۴ حذف نمی‌شود: tsvector کلمهٔ کامل/پیشوند را می‌گیرد،
-- ولی تطبیق «وسط واژه» (مثلاً «استکهلم» داخل «حومهٔ استکهلم») و غلط تایپی
-- همچنان از مسیر ILIKE/similarity می‌آید؛ شرط WHERE هر دو را OR می‌کند.
ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS search_vector tsvector GENERATED ALWAYS AS (
    to_tsvector(
      'simple',
      coalesce(name, '') || ' ' || coalesce(tagline, '') || ' ' || coalesce(description, '')
    )
  ) STORED;

CREATE INDEX IF NOT EXISTS idx_companies_search_vector
  ON companies USING gin (search_vector);

-- ویو عمومی باید ستون تازه را هم ببرد، وگرنه مسیر /businesses نمی‌تواند
-- `b.search_vector` را بخواند و مجبور می‌شود دوباره به companies join کند.
-- ستون تازه باید «آخر» فهرست بیاید: CREATE OR REPLACE VIEW فقط می‌تواند
-- ستون به انتها اضافه کند و جابه‌جایی/میان‌افزودن را رد می‌کند.
CREATE OR REPLACE VIEW published_businesses AS
SELECT co.id, co.slug, co.name, co.tagline, co.description,
       co.website_url, co.logo_url, co.contact_email, co.contact_phone,
       co.is_verified, co.published_at, co.created_at,
       c.slug AS category_slug, c.name_fa AS category_name,
       l.slug AS city_slug, l.name_fa AS city_name,
       co.search_vector
FROM companies co
LEFT JOIN business_categories c ON c.id = co.category_id
LEFT JOIN locations l ON l.id = co.location_id
WHERE co.is_published
  AND (co.published_at IS NULL OR co.published_at <= now());
