-- =============================================================================
-- Add token expiry and rotation support for listing management tokens
-- BUG-03-09, BUG-06-07: Bearer token hardening
-- =============================================================================

-- Add expiration timestamp for management tokens (30 days default)
ALTER TABLE job_ads
  ADD COLUMN IF NOT EXISTS manage_token_expires_at timestamptz
  DEFAULT (now() + interval '30 days');

ALTER TABLE classified_ads
  ADD COLUMN IF NOT EXISTS manage_token_expires_at timestamptz
  DEFAULT (now() + interval '30 days');

-- Index for efficient cleanup of expired tokens
CREATE INDEX IF NOT EXISTS idx_job_ads_manage_token_expires
  ON job_ads (manage_token_expires_at)
  WHERE manage_token_expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_classified_ads_manage_token_expires
  ON classified_ads (manage_token_expires_at)
  WHERE manage_token_expires_at IS NOT NULL;

-- Comments
COMMENT ON COLUMN job_ads.manage_token_expires_at IS 'انقضای توکن مدیریت; پس از این تاریخ نیاز به ریدایرکت از ایمیل';
COMMENT ON COLUMN classified_ads.manage_token_expires_at IS 'انقضای توکن مدیریت; پس از این تاریخ نیاز به ریدایرکت از ایمیل';

-- Function to generate short-lived signed manage link (JWT-based)
-- This would be implemented in application code, not SQL