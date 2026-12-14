-- =============================================================================
-- Wave 1–3: عملیات پنل، بازبینی، بازیابی، هم‌زمانی، گزارش و 2FA
-- =============================================================================

-- --- صف بازبینی -------------------------------------------------------------
ALTER TABLE ad_requests
  ADD COLUMN IF NOT EXISTS public_token uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS rejection_reason text,
  ADD COLUMN IF NOT EXISTS internal_note text,
  ADD COLUMN IF NOT EXISTS assigned_to bigint REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

CREATE UNIQUE INDEX IF NOT EXISTS ad_requests_public_token_key
  ON ad_requests (public_token);

CREATE INDEX IF NOT EXISTS idx_ad_requests_open
  ON ad_requests (created_at ASC)
  WHERE status IN ('pending', 'needs_info');

CREATE INDEX IF NOT EXISTS idx_ad_requests_assigned
  ON ad_requests (assigned_to, created_at ASC)
  WHERE status IN ('pending', 'needs_info');

ALTER TABLE ad_requests
  DROP CONSTRAINT IF EXISTS ad_request_rejection_reason_valid;
ALTER TABLE ad_requests
  ADD CONSTRAINT ad_request_rejection_reason_valid
  CHECK (
    rejection_reason IS NULL
    OR rejection_reason IN ('incomplete', 'incompatible', 'prohibited', 'duplicate', 'other')
  );

-- --- آگهی/کمپین: حذف نرم و نسخه برای جلوگیری از بازنویسی هم‌زمان ------------
ALTER TABLE ad_creatives
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz,
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

ALTER TABLE ad_campaigns
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_creatives_not_deleted
  ON ad_creatives (priority DESC)
  WHERE deleted_at IS NULL;

-- --- گزارش روزانه: ایندکس کمپین/تاریخ --------------------------------------
CREATE INDEX IF NOT EXISTS idx_ad_stats_campaign_day
  ON ad_stats_daily (campaign_id, day DESC);

CREATE INDEX IF NOT EXISTS idx_ad_stats_day
  ON ad_stats_daily (day DESC);

-- --- تاریخچه تغییرات پنل ----------------------------------------------------
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_user_id bigint REFERENCES users (id) ON DELETE SET NULL,
  action        text NOT NULL,
  entity_type   text NOT NULL,
  entity_id     text,
  before_data   jsonb,
  after_data    jsonb,
  ip_address    inet,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_created
  ON admin_audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_entity
  ON admin_audit_log (entity_type, entity_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_actor
  ON admin_audit_log (actor_user_id, created_at DESC);

-- --- صندوق خروجی اعلان‌ها (بدون وابستگی به سرویس ایمیل) --------------------
CREATE TABLE IF NOT EXISTS notification_outbox (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id  bigint REFERENCES ad_requests (id) ON DELETE CASCADE,
  recipient   text NOT NULL,
  template    text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  status      text NOT NULL DEFAULT 'queued'
              CHECK (status IN ('queued', 'sent', 'skipped', 'failed')),
  attempts    smallint NOT NULL DEFAULT 0,
  last_error  text,
  sent_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_notification_outbox_status
  ON notification_outbox (status, created_at ASC);

-- --- 2FA --------------------------------------------------------------------
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS totp_secret text,
  ADD COLUMN IF NOT EXISTS totp_enabled_at timestamptz,
  ADD COLUMN IF NOT EXISTS totp_last_step bigint;

CREATE TABLE IF NOT EXISTS user_recovery_codes (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_hash  text NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, code_hash)
);

CREATE TABLE IF NOT EXISTS two_factor_challenges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_two_factor_challenges_expiry
  ON two_factor_challenges (expires_at);
