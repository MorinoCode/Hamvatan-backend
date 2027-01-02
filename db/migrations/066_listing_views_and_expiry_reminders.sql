-- =============================================================================
-- ۰۶۶) شمارندهٔ بازدید آگهی‌ها + یادآوری پیش از انقضا (۳ روز قبل از expires_at)
-- =============================================================================

ALTER TABLE job_ads
  ADD COLUMN IF NOT EXISTS views_count        integer     NOT NULL DEFAULT 0 CHECK (views_count >= 0),
  ADD COLUMN IF NOT EXISTS expiry_reminded_at timestamptz;

ALTER TABLE classified_ads
  ADD COLUMN IF NOT EXISTS views_count        integer     NOT NULL DEFAULT 0 CHECK (views_count >= 0),
  ADD COLUMN IF NOT EXISTS expiry_reminded_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_job_ads_expiring_reminder
  ON job_ads (expires_at)
  WHERE status = 'active' AND expires_at IS NOT NULL AND expiry_reminded_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_classified_ads_expiring_reminder
  ON classified_ads (expires_at)
  WHERE status = 'active' AND expires_at IS NOT NULL AND expiry_reminded_at IS NULL;
