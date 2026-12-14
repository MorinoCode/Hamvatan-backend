-- بازبینی آگهی‌های ثبت‌شده توسط کاربر.
--
-- وضعیت‌ها از همان enum `listing_status` استفاده می‌کنند: pending_review → active
-- (تأیید و انتشار) یا rejected (رد با دلیل). این migration فقط ردپای بازبینی را
-- اضافه می‌کند تا معلوم باشد چه کسی و چه زمانی تصمیم گرفته و چرا.

ALTER TABLE classified_ads
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS reviewed_by bigint REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS review_note text,
  ADD COLUMN IF NOT EXISTS rejection_reason text;

ALTER TABLE job_ads
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS reviewed_by bigint REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS review_note text,
  ADD COLUMN IF NOT EXISTS rejection_reason text;

-- صف بازبینی همیشه «قدیمی‌ترین pending_review اول» را می‌خواند.
CREATE INDEX IF NOT EXISTS idx_classified_ads_pending_review
  ON classified_ads (created_at ASC)
  WHERE status = 'pending_review';

CREATE INDEX IF NOT EXISTS idx_job_ads_pending_review
  ON job_ads (created_at ASC)
  WHERE status = 'pending_review';
