-- =============================================================================
-- ۰۶۵) ثبت کسب‌وکار توسط کاربر + تکمیل اطلاعات پروفایل کسب‌وکار
-- (آدرس، گوگل‌مپ، ساعات کاری، اینستاگرام، تلگرام و صف بازبینی)
-- =============================================================================

ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS address               text,
  ADD COLUMN IF NOT EXISTS maps_url              text,
  ADD COLUMN IF NOT EXISTS opening_hours         text,
  ADD COLUMN IF NOT EXISTS instagram_url         text,
  ADD COLUMN IF NOT EXISTS telegram_url          text,
  ADD COLUMN IF NOT EXISTS submitted_by_user_id  bigint REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS submission_status     text   NOT NULL DEFAULT 'approved';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'companies_submission_status_check') THEN
    ALTER TABLE companies
      ADD CONSTRAINT companies_submission_status_check
      CHECK (submission_status IN ('pending_review', 'approved', 'rejected'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_companies_pending_review
  ON companies (created_at DESC)
  WHERE submission_status = 'pending_review';

-- ستون‌های جدید صرفاً در انتهای ویو اضافه می‌شوند تا ترتیب ستون‌های قبلی دست‌نخورده بماند.
CREATE OR REPLACE VIEW published_businesses AS
SELECT co.id, co.slug, co.name, co.tagline, co.description,
       co.website_url, co.logo_url, co.contact_email, co.contact_phone,
       co.is_verified, co.published_at, co.created_at,
       c.slug AS category_slug, c.name_fa AS category_name,
       l.slug AS city_slug, l.name_fa AS city_name,
       co.search_vector,
       co.updated_at,
       co.address,
       co.maps_url,
       co.opening_hours,
       co.instagram_url,
       co.telegram_url
FROM companies co
LEFT JOIN business_categories c ON c.id = co.category_id
LEFT JOIN locations l ON l.id = co.location_id
WHERE co.is_published
  AND (co.published_at IS NULL OR co.published_at <= now());
