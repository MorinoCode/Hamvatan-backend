-- =============================================================================
-- Tillsammans — اسکیمای PostgreSQL
-- نسخه: ۱ (MVP، آماده برای مقیاس)
-- نیازمند: PostgreSQL 14+   (برای generated column و پارتیشن‌بندی اعلانی)
-- نکته سازگاری: ستون identity روی جدول پارتیشن‌بندی‌شده فقط از PostgreSQL 17 مجاز است،
-- بنابراین دو جدول رویداد از bigserial استفاده می‌کنند تا روی ۱۴/۱۵/۱۶ هم اجرا شوند.
-- اجرا:   psql -d tillsamans -f schema.sql
--
-- قواعد این اسکیمای:
--   ۱) هر مفهوم یک جدول جدا دارد؛ هیچ لیست/دسته/ویژگی در ستون متنی ذخیره نمی‌شود.
--   ۲) شناسه داخلی bigint است (ایندکس کوچک و سریع)؛ در URL فقط slug می‌آید.
--   ۳) همه زمان‌ها timestamptz هستند.
--   ۴) حذف فیزیکی ممنوع است؛ حذف = تغییر status (به‌جز رویدادهای تحلیلی قدیمی).
--   ۵) رویدادهای نمایش/کلیک پارتیشن‌بندی ماهانه‌اند تا جدول‌ها سنگین نشوند.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- ۰) افزونه‌ها
-- -----------------------------------------------------------------------------
-- pg_trgm برای جست‌وجوی فازی فارسی (Postgres دیکشنری stemming فارسی ندارد)
CREATE EXTENSION IF NOT EXISTS pg_trgm;


-- -----------------------------------------------------------------------------
-- ۱) انواع شمارشی (Enum) — مقادیر ثابت و کنترل‌شده
-- -----------------------------------------------------------------------------
CREATE TYPE listing_status AS ENUM (
  'draft', 'pending_review', 'active', 'paused', 'expired', 'rejected'
);

CREATE TYPE news_status AS ENUM ('draft', 'published', 'archived');

CREATE TYPE employment_type AS ENUM (
  'full_time', 'part_time', 'remote', 'internship', 'temporary'
);

CREATE TYPE salary_period AS ENUM ('hour', 'month', 'year', 'total');

CREATE TYPE price_type AS ENUM ('fixed', 'negotiable', 'free', 'per_month');

CREATE TYPE language_requirement AS ENUM ('required', 'preferred');

CREATE TYPE classified_field_type AS ENUM (
  'text', 'number', 'boolean', 'date', 'select', 'multiselect'
);

CREATE TYPE campaign_status AS ENUM ('draft', 'active', 'paused', 'finished', 'archived');

CREATE TYPE creative_type AS ENUM ('banner', 'sponsored_card', 'text_link');

COMMENT ON TYPE creative_type IS
  'باید با AD_TYPE در frontend/src/constants/adPlacements.js هم‌نام باشد';


-- =============================================================================
-- ۲) جدول‌های مرجع (Dimension)
-- =============================================================================

-- شهرها/مناطق سوئد
CREATE TABLE locations (
  id          smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug        text     NOT NULL UNIQUE,
  name_fa     text     NOT NULL,
  name_sv     text,
  county      text,
  is_active   boolean  NOT NULL DEFAULT true,
  sort_order  smallint NOT NULL DEFAULT 0
);

CREATE INDEX idx_locations_active ON locations (sort_order)
  WHERE is_active;

-- دسته‌بندی اخبار (تک‌سطحی در MVP؛ parent_id برای زیردسته در آینده)
CREATE TABLE news_categories (
  id          smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug        text     NOT NULL UNIQUE,
  name_fa     text     NOT NULL,
  parent_id   smallint REFERENCES news_categories (id) ON DELETE RESTRICT,
  is_active   boolean  NOT NULL DEFAULT true,
  sort_order  smallint NOT NULL DEFAULT 0
);

-- دسته‌بندی مشاغل (IT، رستوران، حمل‌ونقل، ...)
CREATE TABLE job_categories (
  id          smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug        text     NOT NULL UNIQUE,
  name_fa     text     NOT NULL,
  is_active   boolean  NOT NULL DEFAULT true,
  sort_order  smallint NOT NULL DEFAULT 0
);

-- زبان‌ها (نیازمندی آگهی کاری)
CREATE TABLE languages (
  code    text PRIMARY KEY,          -- ISO 639-1: 'fa', 'sv', 'en'
  name_fa text NOT NULL
);

-- منابع خبر (Migrationsverket، SCB، رسانه‌ها) — برای ذکر منبع
CREATE TABLE news_sources (
  id          smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug        text NOT NULL UNIQUE,
  name        text NOT NULL,
  website_url text,
  kind        text,                  -- government | media | agency | other
  is_active   boolean NOT NULL DEFAULT true
);

-- برچسب‌های خبر (M2M با خبر)
CREATE TABLE tags (
  id      integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug    text NOT NULL UNIQUE,
  name_fa text NOT NULL
);

-- کسب‌وکارها: هم برای کارفرمای آگهی کاری، هم پروفایل مشتری تبلیغاتی/بک‌لینک
CREATE TABLE companies (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug         text   NOT NULL UNIQUE,
  name         text   NOT NULL,
  website_url  text,
  logo_url     text,
  description  text,
  location_id  smallint REFERENCES locations (id) ON DELETE SET NULL,
  is_verified  boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_companies_location ON companies (location_id);
CREATE INDEX idx_companies_verified ON companies (is_verified) WHERE is_verified;


-- =============================================================================
-- ۳) اخبار
-- =============================================================================

CREATE TABLE news_articles (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug          text NOT NULL UNIQUE,
  category_id   smallint NOT NULL REFERENCES news_categories (id) ON DELETE RESTRICT,
  source_id     smallint REFERENCES news_sources (id) ON DELETE SET NULL,
  source_url    text,                        -- لینک خبر اصلی (اعتبار و حقوق نشر)
  title         text NOT NULL,
  summary       text,
  body          text NOT NULL DEFAULT '',    -- متن/مارک‌داون فارسی
  cover_image_url text,
  -- متن جانشین کاور (صفحه‌خوان و موتور جست‌وجو)؛ با بودن کاور الزامی است.
  image_alt     text,
  reading_time_minutes smallint,
  status        news_status NOT NULL DEFAULT 'draft',
  published_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  view_count    integer NOT NULL DEFAULT 0,
  search_vector tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(summary, ''))
  ) STORED,

  CONSTRAINT news_published_needs_date
    CHECK (status <> 'published' OR published_at IS NOT NULL),
  CONSTRAINT news_slug_format
    CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
);

-- برچسب‌های هر خبر
CREATE TABLE news_article_tags (
  article_id bigint  NOT NULL REFERENCES news_articles (id) ON DELETE CASCADE,
  tag_id     integer NOT NULL REFERENCES tags (id) ON DELETE CASCADE,
  PRIMARY KEY (article_id, tag_id)
);

CREATE INDEX idx_news_tags_tag ON news_article_tags (tag_id);


-- =============================================================================
-- ۴) آگهی‌های کاری
-- =============================================================================

CREATE TABLE job_ads (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug            text NOT NULL UNIQUE,
  company_id      bigint REFERENCES companies (id) ON DELETE SET NULL,
  company_name    text,                         -- آگهی بدون پروفایل شرکت
  category_id     smallint NOT NULL REFERENCES job_categories (id) ON DELETE RESTRICT,
  location_id     smallint REFERENCES locations (id) ON DELETE SET NULL,
  title           text NOT NULL,
  description     text NOT NULL,
  employment_type employment_type NOT NULL DEFAULT 'full_time',
  is_remote       boolean NOT NULL DEFAULT false,
  salary_min      numeric(12, 2),
  salary_max      numeric(12, 2),
  salary_currency text NOT NULL DEFAULT 'SEK',
  salary_period   salary_period,
  contact_email   text,
  apply_url       text,
  status          listing_status NOT NULL DEFAULT 'pending_review',
  published_at    timestamptz,
  expires_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  view_count      integer NOT NULL DEFAULT 0,
  search_vector   tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(description, ''))
  ) STORED,

  CONSTRAINT job_salary_range
    CHECK (salary_min IS NULL OR salary_max IS NULL OR salary_min <= salary_max),
  CONSTRAINT job_salary_non_negative
    CHECK (coalesce(salary_min, 0) >= 0 AND coalesce(salary_max, 0) >= 0),
  CONSTRAINT job_currency_len CHECK (length(salary_currency) = 3),
  CONSTRAINT job_expires_after_publish
    CHECK (expires_at IS NULL OR published_at IS NULL OR expires_at > published_at),
  CONSTRAINT job_has_contact
    CHECK (status = 'draft' OR contact_email IS NOT NULL OR apply_url IS NOT NULL),
  CONSTRAINT job_slug_format CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  CONSTRAINT job_company_present
    CHECK (company_id IS NOT NULL OR company_name IS NOT NULL)
);

-- زبان مورد نیاز هر آگهی کاری (جدول جدا، نه ستون آرایه)
CREATE TABLE job_ad_languages (
  job_ad_id        bigint NOT NULL REFERENCES job_ads (id) ON DELETE CASCADE,
  language_code    text   NOT NULL REFERENCES languages (code) ON DELETE RESTRICT,
  requirement      language_requirement NOT NULL DEFAULT 'required',
  PRIMARY KEY (job_ad_id, language_code)
);

CREATE INDEX idx_job_languages_code ON job_ad_languages (language_code);


-- =============================================================================
-- ۵) آگهی‌های متفرقه (با فیلد اختصاصی هر دسته)
-- =============================================================================

CREATE TABLE classified_categories (
  id          smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug        text     NOT NULL UNIQUE,
  name_fa     text     NOT NULL,
  is_active   boolean  NOT NULL DEFAULT true,
  sort_order  smallint NOT NULL DEFAULT 0
);

-- تعریف فیلدهای اختصاصی هر دسته (مثلاً مسکن: متراژ، تعداد اتاق، مبله)
-- این جدول «قرارداد» است؛ مقدار هر آگهی در classified_ads.attributes ذخیره می‌شود.
CREATE TABLE classified_category_fields (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  category_id   smallint NOT NULL REFERENCES classified_categories (id) ON DELETE CASCADE,
  key           text NOT NULL,                     -- 'rooms', 'size_sqm'
  label_fa      text NOT NULL,
  field_type    classified_field_type NOT NULL DEFAULT 'text',
  unit          text,                              -- 'متر مربع', 'کرون'
  is_required   boolean NOT NULL DEFAULT false,
  is_filterable boolean NOT NULL DEFAULT false,    -- در فیلترهای جست‌وجو نمایش داده شود
  options       jsonb,                             -- برای select/multiselect
  sort_order    smallint NOT NULL DEFAULT 0,

  CONSTRAINT classified_field_key_format CHECK (key ~ '^[a-z][a-z0-9_]*$'),
  CONSTRAINT classified_field_options_required
    CHECK (field_type NOT IN ('select', 'multiselect') OR options IS NOT NULL),
  UNIQUE (category_id, key)
);

CREATE INDEX idx_classified_fields_category
  ON classified_category_fields (category_id, sort_order);

CREATE TABLE classified_ads (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug          text NOT NULL UNIQUE,
  category_id   smallint NOT NULL REFERENCES classified_categories (id) ON DELETE RESTRICT,
  location_id   smallint REFERENCES locations (id) ON DELETE SET NULL,
  title         text NOT NULL,
  description   text NOT NULL,
  price_amount  numeric(12, 2),
  price_type    price_type NOT NULL DEFAULT 'negotiable',
  currency      text NOT NULL DEFAULT 'SEK',
  attributes    jsonb NOT NULL DEFAULT '{}'::jsonb,   -- مقدار فیلدهای دسته
  contact_name  text,
  contact_email text,
  contact_phone text,
  status        listing_status NOT NULL DEFAULT 'pending_review',
  published_at  timestamptz,
  expires_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  view_count    integer NOT NULL DEFAULT 0,
  search_vector tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(description, ''))
  ) STORED,

  CONSTRAINT classified_attributes_is_object CHECK (jsonb_typeof(attributes) = 'object'),
  CONSTRAINT classified_price_non_negative
    CHECK (price_amount IS NULL OR price_amount >= 0),
  CONSTRAINT classified_price_rule
    CHECK (price_type IN ('free', 'negotiable') OR price_amount IS NOT NULL),
  CONSTRAINT classified_currency_len CHECK (length(currency) = 3),
  CONSTRAINT classified_expires_after_publish
    CHECK (expires_at IS NULL OR published_at IS NULL OR expires_at > published_at),
  CONSTRAINT classified_has_contact
    CHECK (status = 'draft' OR contact_email IS NOT NULL OR contact_phone IS NOT NULL),
  CONSTRAINT classified_slug_format CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
);

-- تصاویر هر آگهی متفرقه (جدول جدا برای ترتیب/ابعاد/متادیتا)
CREATE TABLE classified_ad_images (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ad_id       bigint NOT NULL REFERENCES classified_ads (id) ON DELETE CASCADE,
  url         text   NOT NULL,
  width       integer,
  height      integer,
  sort_order  smallint NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT classified_image_dims
    CHECK (coalesce(width, 0) > 0 AND coalesce(height, 0) > 0)
);

CREATE UNIQUE INDEX uq_classified_images_order
  ON classified_ad_images (ad_id, sort_order);


-- =============================================================================
-- ۶) تبلیغات (Advertisers → Campaigns → Creatives → Placements)
-- =============================================================================

CREATE TABLE advertisers (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id    bigint REFERENCES companies (id) ON DELETE SET NULL,
  name          text NOT NULL,
  contact_email text,
  website_url   text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_advertisers_company ON advertisers (company_id);

-- جایگاه‌ها؛ code باید با PLACEMENT در فرانت‌اند یکی باشد
CREATE TABLE ad_placements (
  id         smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code       text NOT NULL UNIQUE,
  label_fa   text NOT NULL,
  max_items  smallint NOT NULL DEFAULT 1 CHECK (max_items > 0),
  is_active  boolean NOT NULL DEFAULT true,

  CONSTRAINT ad_placement_code_format CHECK (code ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
);

CREATE TABLE ad_campaigns (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  advertiser_id bigint NOT NULL REFERENCES advertisers (id) ON DELETE RESTRICT,
  name          text NOT NULL,
  status        campaign_status NOT NULL DEFAULT 'draft',
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  budget_total  numeric(12, 2),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT campaign_dates CHECK (ends_at > starts_at),
  CONSTRAINT campaign_budget_non_negative
    CHECK (budget_total IS NULL OR budget_total >= 0)
);

CREATE INDEX idx_campaigns_advertiser ON ad_campaigns (advertiser_id);
CREATE INDEX idx_campaigns_running ON ad_campaigns (ends_at)
  WHERE status = 'active';

CREATE TABLE ad_creatives (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id   bigint NOT NULL REFERENCES ad_campaigns (id) ON DELETE CASCADE,
  type          creative_type NOT NULL,
  title         text,
  description   text,
  sponsor       text,                        -- نام نمایشی مشتری
  image_url     text,
  image_width   smallint,
  image_height  smallint,
  target_url    text,                        -- اختیاری: تبلیغ می‌تواند بدون لینک نمایش داده شود
  cta_label     text,
  priority      smallint NOT NULL DEFAULT 0,
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT creative_image_dims CHECK (
    image_url IS NULL
    OR (coalesce(image_width, 0) > 0 AND coalesce(image_height, 0) > 0)
  ),
  -- تصویر/عنوان/زیرنویس/لینک همه اختیاری‌اند؛ فرم پنل به همه اجازهٔ خالی‌بودن می‌دهد.
  CONSTRAINT creative_target_url_http
    CHECK (target_url ~* '^https?://')
);

CREATE INDEX idx_creatives_campaign ON ad_creatives (campaign_id);
CREATE INDEX idx_creatives_active ON ad_creatives (priority DESC)
  WHERE is_active;

-- یک آگهی می‌تواند در چند جایگاه اجرا شود (وزن برای چرخش نمایش)
CREATE TABLE ad_creative_placements (
  creative_id  bigint   NOT NULL REFERENCES ad_creatives (id) ON DELETE CASCADE,
  placement_id smallint NOT NULL REFERENCES ad_placements (id) ON DELETE CASCADE,
  weight       smallint NOT NULL DEFAULT 1 CHECK (weight > 0),
  PRIMARY KEY (creative_id, placement_id)
);

CREATE INDEX idx_creative_placements_placement
  ON ad_creative_placements (placement_id);


-- =============================================================================
-- ۷) رویدادهای نمایش و کلیک — پارتیشن ماهانه
-- =============================================================================
-- چرا بدون FOREIGN KEY؟ این دو جدول append-only و پرحجم‌اند (میلیون‌ها ردیف در ماه)؛
-- هر FK یک بررسی اضافه روی مسیر نوشتن دارد. صحت با کد اپ + پاک‌سازی پارتیشن حفظ می‌شود.

CREATE TABLE ad_impressions (
  id           bigserial,               -- bigserial: identity روی جدول پارتیشن‌بندی‌شده تا PG16 مجاز نیست
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  creative_id  bigint   NOT NULL,
  campaign_id  bigint   NOT NULL,
  placement_id smallint NOT NULL,
  advertiser_id bigint,                 -- denormalized: گزارش‌گیری سریع مشتری
  session_id   text,                    -- برای حذف نمایش تکراری در یک بازدید
  path         text,                    -- مسیر صفحه‌ای که آگهی دیده شد
  PRIMARY KEY (id, occurred_at)         -- کلید پارتیشن باید جزء PK باشد
) PARTITION BY RANGE (occurred_at);

CREATE TABLE ad_clicks (
  id           bigserial,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  creative_id  bigint   NOT NULL,
  campaign_id  bigint   NOT NULL,
  placement_id smallint NOT NULL,
  advertiser_id bigint,
  session_id   text,
  path         text,
  PRIMARY KEY (id, occurred_at)
) PARTITION BY RANGE (occurred_at);

-- ساخت پارتیشن ماه موردنظر (idempotent) — در cron ماهانه هم صدا زده می‌شود
CREATE OR REPLACE FUNCTION ensure_ad_event_partition(target_month date)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  start_date date := date_trunc('month', target_month)::date;
  end_date   date := (date_trunc('month', target_month) + interval '1 month')::date;
  suffix     text := to_char(start_date, 'YYYY_MM');
BEGIN
  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS ad_impressions_%s PARTITION OF ad_impressions
       FOR VALUES FROM (%L) TO (%L)', suffix, start_date, end_date);

  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS ad_clicks_%s PARTITION OF ad_clicks
       FOR VALUES FROM (%L) TO (%L)', suffix, start_date, end_date);
END;
$$;

-- سه ماه جاری/بعد را از قبل بساز
SELECT ensure_ad_event_partition(now()::date);
SELECT ensure_ad_event_partition((now() + interval '1 month')::date);
SELECT ensure_ad_event_partition((now() + interval '2 months')::date);

-- آمار روزانه (rollup) — گزارش‌ها از اینجا خوانده می‌شوند، نه از رویدادهای خام
CREATE TABLE ad_stats_daily (
  day          date     NOT NULL,
  creative_id  bigint   NOT NULL,
  campaign_id  bigint   NOT NULL,
  placement_id smallint NOT NULL,
  impressions  integer  NOT NULL DEFAULT 0 CHECK (impressions >= 0),
  clicks       integer  NOT NULL DEFAULT 0 CHECK (clicks >= 0),
  PRIMARY KEY (day, creative_id, placement_id)
);

CREATE INDEX idx_ad_stats_creative ON ad_stats_daily (creative_id, day DESC);


-- =============================================================================
-- ۸) ایندکس‌ها (بر اساس کوئری‌های واقعی صفحه‌ها)
-- =============================================================================

-- ---- اخبار ----
CREATE INDEX idx_news_published ON news_articles (published_at DESC)
  WHERE status = 'published';

CREATE INDEX idx_news_category_published ON news_articles (category_id, published_at DESC)
  WHERE status = 'published';

CREATE INDEX idx_news_search ON news_articles USING gin (search_vector);

CREATE INDEX idx_news_title_trgm ON news_articles USING gin (title gin_trgm_ops);

-- ---- آگهی‌های کاری ----
CREATE INDEX idx_jobs_active ON job_ads (published_at DESC)
  WHERE status = 'active';

CREATE INDEX idx_jobs_category_active ON job_ads (category_id, published_at DESC)
  WHERE status = 'active';

CREATE INDEX idx_jobs_location_active ON job_ads (location_id, published_at DESC)
  WHERE status = 'active';

CREATE INDEX idx_jobs_company ON job_ads (company_id);

CREATE INDEX idx_jobs_search ON job_ads USING gin (search_vector);
CREATE INDEX idx_jobs_title_trgm ON job_ads USING gin (title gin_trgm_ops);

-- ---- آگهی‌های متفرقه ----
CREATE INDEX idx_classifieds_active ON classified_ads (published_at DESC)
  WHERE status = 'active';

CREATE INDEX idx_classifieds_category_active
  ON classified_ads (category_id, published_at DESC)
  WHERE status = 'active';

CREATE INDEX idx_classifieds_location_active
  ON classified_ads (location_id, published_at DESC)
  WHERE status = 'active';

-- فیلتر قیمت در یک دسته (صفحه مسکن/خودرو)
CREATE INDEX idx_classifieds_category_price
  ON classified_ads (category_id, price_amount)
  WHERE status = 'active' AND price_amount IS NOT NULL;

-- فیلتر روی فیلدهای اختصاصی دسته‌ها (attributes @> '{"rooms": 2}')
CREATE INDEX idx_classifieds_attributes ON classified_ads USING gin (attributes jsonb_path_ops);

CREATE INDEX idx_classifieds_search ON classified_ads USING gin (search_vector);
CREATE INDEX idx_classifieds_title_trgm ON classified_ads USING gin (title gin_trgm_ops);

-- ---- رویدادهای تبلیغات ----
CREATE INDEX idx_impressions_creative ON ad_impressions (creative_id, occurred_at DESC);
CREATE INDEX idx_impressions_campaign ON ad_impressions (campaign_id, occurred_at DESC);
CREATE INDEX idx_impressions_placement ON ad_impressions (placement_id, occurred_at DESC);

CREATE INDEX idx_clicks_creative ON ad_clicks (creative_id, occurred_at DESC);
CREATE INDEX idx_clicks_campaign ON ad_clicks (campaign_id, occurred_at DESC);
CREATE INDEX idx_clicks_placement ON ad_clicks (placement_id, occurred_at DESC);


-- =============================================================================
-- ۹) تریگر updated_at
-- =============================================================================
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_companies_updated
  BEFORE UPDATE ON companies
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_news_updated
  BEFORE UPDATE ON news_articles
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_job_ads_updated
  BEFORE UPDATE ON job_ads
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_classified_ads_updated
  BEFORE UPDATE ON classified_ads
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_campaigns_updated
  BEFORE UPDATE ON ad_campaigns
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_creatives_updated
  BEFORE UPDATE ON ad_creatives
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();


-- =============================================================================
-- ۱۰) ویوهای آماده برای API (همه فیلترهای «فعال بودن» یک‌جا)
-- =============================================================================

CREATE VIEW published_news AS
SELECT a.*, c.slug AS category_slug, c.name_fa AS category_name
FROM news_articles a
JOIN news_categories c ON c.id = a.category_id
WHERE a.status = 'published' AND a.published_at <= now();

CREATE VIEW active_job_ads AS
SELECT j.*,
       coalesce(co.name, j.company_name) AS company_display_name,
       co.logo_url AS company_logo_url
FROM job_ads j
LEFT JOIN companies co ON co.id = j.company_id
WHERE j.status = 'active'
  AND j.published_at <= now()
  AND (j.expires_at IS NULL OR j.expires_at > now());

CREATE VIEW active_classified_ads AS
SELECT a.*, c.slug AS category_slug, c.name_fa AS category_name
FROM classified_ads a
JOIN classified_categories c ON c.id = a.category_id
WHERE a.status = 'active'
  AND a.published_at <= now()
  AND (a.expires_at IS NULL OR a.expires_at > now());

-- آگهی‌های تبلیغاتی آماده نمایش: خلاقیت فعال + کمپین در بازه زمانی
CREATE VIEW active_ad_creatives AS
SELECT cr.*, cp.advertiser_id, cp.status AS campaign_status,
       cp.starts_at, cp.ends_at
FROM ad_creatives cr
JOIN ad_campaigns cp ON cp.id = cr.campaign_id
WHERE cr.is_active
  AND cp.status = 'active'
  AND cp.starts_at <= now()
  AND cp.ends_at > now();


-- =============================================================================
-- ۱۱) توابع نگه‌داری (برای cron/کار پس‌زمینه)
-- =============================================================================

-- انقضای آگهی‌ها: آگهی فعالی که expires_at آن گذشته، expired می‌شود
CREATE OR REPLACE FUNCTION expire_stale_listings()
RETURNS TABLE (expired_jobs integer, expired_classifieds integer)
LANGUAGE plpgsql
AS $$
DECLARE
  jobs integer;
  classifieds integer;
BEGIN
  UPDATE job_ads
     SET status = 'expired'
   WHERE status = 'active'
     AND expires_at IS NOT NULL
     AND expires_at <= now();
  GET DIAGNOSTICS jobs = ROW_COUNT;

  UPDATE classified_ads
     SET status = 'expired'
   WHERE status = 'active'
     AND expires_at IS NOT NULL
     AND expires_at <= now();
  GET DIAGNOSTICS classifieds = ROW_COUNT;

  RETURN QUERY SELECT jobs, classifieds;
END;
$$;

-- جمع‌زدن آمار یک روز از رویدادهای خام در ad_stats_daily
CREATE OR REPLACE FUNCTION rollup_ad_stats(target_day date)
RETURNS void
LANGUAGE sql
AS $$
  INSERT INTO ad_stats_daily (day, creative_id, campaign_id, placement_id, impressions, clicks)
  SELECT target_day,
         coalesce(i.creative_id, c.creative_id) AS creative_id,
         coalesce(i.campaign_id, c.campaign_id) AS campaign_id,
         coalesce(i.placement_id, c.placement_id) AS placement_id,
         coalesce(i.impressions, 0)::integer AS impressions,
         coalesce(c.clicks, 0)::integer AS clicks
  FROM (
      SELECT creative_id, campaign_id, placement_id, count(*)::integer AS impressions
      FROM ad_impressions
      WHERE occurred_at >= target_day
        AND occurred_at < target_day + 1
      GROUP BY creative_id, campaign_id, placement_id
  ) i
  FULL OUTER JOIN (
      SELECT creative_id, campaign_id, placement_id, count(*)::integer AS clicks
      FROM ad_clicks
      WHERE occurred_at >= target_day
        AND occurred_at < target_day + 1
      GROUP BY creative_id, campaign_id, placement_id
  ) c
    ON c.creative_id = i.creative_id
   AND c.placement_id = i.placement_id
  ON CONFLICT (day, creative_id, placement_id) DO UPDATE
    SET campaign_id = EXCLUDED.campaign_id,
        impressions = EXCLUDED.impressions,
        clicks = EXCLUDED.clicks;
$$;
