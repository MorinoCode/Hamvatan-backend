-- =============================================================================
-- Tillsammans — دایرکتوری معرفی کسب‌وکارها
-- اجرا:  npm run db:setup   (بعد از schema.sql و auth.sql؛ idempotent است)
--
-- پروفایل کسب‌وکار روی همان جدول `companies` ساخته می‌شود، چون این جدول از
-- ابتدا برای همین منظور (کارفرما/مشتری تبلیغات/پروفایل) طراحی شده است.
-- ستون‌های تازه با DEFAULT امن اضافه می‌شوند تا ردیف‌های موجود (کارفرمایان
-- آگهی کاری و آگهی‌دهندگان) بدون تغییر معتبر بمانند و به‌طور پیش‌فرض در
-- دایرکتوری نمایش داده نشوند.
-- =============================================================================

-- دسته‌بندی کسب‌وکارها (قابل مدیریت در پنل ادمین)
CREATE TABLE IF NOT EXISTS business_categories (
  id          smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug        text     NOT NULL UNIQUE,
  name_fa     text     NOT NULL,
  is_active   boolean  NOT NULL DEFAULT true,
  sort_order  smallint NOT NULL DEFAULT 0,

  CONSTRAINT business_category_slug_format CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
);

-- ستون‌های پروفایل دایرکتوری روی companies
ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS category_id   smallint REFERENCES business_categories (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS tagline       text,
  ADD COLUMN IF NOT EXISTS contact_email text,
  ADD COLUMN IF NOT EXISTS contact_phone text,
  ADD COLUMN IF NOT EXISTS is_published  boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS published_at  timestamptz;

-- ایندکس فهرست عمومی: «کسب‌وکارهای منتشرشده، جدیدترین اول» و فیلتر دسته
CREATE INDEX IF NOT EXISTS idx_companies_published
  ON companies (published_at DESC NULLS LAST)
  WHERE is_published;

-- همان الگوی slug بقیه محتوا؛ برای دیتابیس‌های موجود هم امن است.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'companies_slug_format') THEN
    ALTER TABLE companies
      ADD CONSTRAINT companies_slug_format CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$');
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_companies_category_published
  ON companies (category_id, published_at DESC NULLS LAST)
  WHERE is_published;

-- ویو آماده API: شرط «منتشرشده + تاریخ انتشار گذشته» فقط یک‌جا تعریف می‌شود.
-- اگر ویو از پیش موجود باشد (مثلاً پس از افزودن ستون‌ها در مایگریشن ۰۶۵)،
-- اجرای دوبارهٔ CREATE OR REPLACE با ستون‌های قدیمی خطای cannot drop columns می‌دهد؛
-- پس فقط در ساخت اولیه ساخته می‌شود و تغییرات بعدی بر عهدهٔ migrations است.
DO $$
BEGIN
  IF to_regclass('public.published_businesses') IS NULL THEN
    CREATE VIEW published_businesses AS
    SELECT co.id, co.slug, co.name, co.tagline, co.description,
           co.website_url, co.logo_url, co.contact_email, co.contact_phone,
           co.is_verified, co.published_at, co.created_at,
           c.slug AS category_slug, c.name_fa AS category_name,
           l.slug AS city_slug, l.name_fa AS city_name
    FROM companies co
    LEFT JOIN business_categories c ON c.id = co.category_id
    LEFT JOIN locations l ON l.id = co.location_id
    WHERE co.is_published
      AND (co.published_at IS NULL OR co.published_at <= now());
  END IF;
END $$;
