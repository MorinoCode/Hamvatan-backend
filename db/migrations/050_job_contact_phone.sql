-- =============================================================================
-- ۰۵۰) شماره تماس اختیاری برای آگهی کاری
-- -----------------------------------------------------------------------------
-- آگهی‌دهنده می‌تواند کنار ایمیل، شماره تلفن هم بگذارد. مقدار در API به E.164
-- (+46…) نرمال می‌شود؛ اینجا فقط سقف طول نگه داشته می‌شود.
-- ویوی active_job_ads با j.* ساخته شده و ستون تازه را خودکار نمی‌بیند، پس
-- با همان تعریف از نو ساخته می‌شود.
-- =============================================================================

ALTER TABLE job_ads ADD COLUMN IF NOT EXISTS contact_phone text;

DO $$
BEGIN
  ALTER TABLE job_ads
    ADD CONSTRAINT job_contact_phone_len CHECK (contact_phone IS NULL OR length(contact_phone) <= 40);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

COMMENT ON COLUMN job_ads.contact_phone IS 'شماره تماس اختیاری آگهی‌دهنده (E.164)';

DROP VIEW IF EXISTS active_job_ads;

CREATE VIEW active_job_ads AS
SELECT j.*,
       coalesce(co.name, j.company_name) AS company_display_name,
       co.logo_url AS company_logo_url
FROM job_ads j
LEFT JOIN companies co ON co.id = j.company_id
WHERE j.status = 'active'
  AND j.published_at <= now()
  AND (j.expires_at IS NULL OR j.expires_at > now());
