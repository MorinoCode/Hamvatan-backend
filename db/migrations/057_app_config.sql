-- =============================================================================
-- ۰۵۷) تنظیمات نسخهٔ اپلیکیشن‌های موبایل (iOS / Android) برای Soft/Force Update
-- و حالت تعمیر و نگهداری بدون نیاز به دیپلوی دوبارهٔ بک‌اند.
-- =============================================================================

CREATE TABLE IF NOT EXISTS app_config (
  platform              text PRIMARY KEY CHECK (platform IN ('ios', 'android')),
  min_supported_version text NOT NULL DEFAULT '0.1.0' CHECK (min_supported_version ~ '^[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}$'),
  latest_version        text NOT NULL DEFAULT '0.1.0' CHECK (latest_version ~ '^[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}$'),
  store_url             text,
  update_message        text,
  maintenance           boolean NOT NULL DEFAULT false,
  maintenance_message   text,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  updated_by            bigint REFERENCES users (id) ON DELETE SET NULL,

  CONSTRAINT app_config_store_url_https CHECK (
    store_url IS NULL OR (store_url ~ '^https://[^[:space:]]+$' AND char_length(store_url) <= 500)
  )
);

INSERT INTO app_config (platform, min_supported_version, latest_version, update_message)
VALUES
  ('ios', '0.1.0', '0.1.0', 'نسخهٔ جدید هم‌وطن در App Store آماده است.'),
  ('android', '0.1.0', '0.1.0', 'نسخهٔ جدید هم‌وطن در Google Play آماده است.')
ON CONFLICT (platform) DO NOTHING;
