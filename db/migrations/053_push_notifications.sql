-- =============================================================================
-- ۰۵۳) پوش نوتیفیکیشن (Web Push VAPID + Capacitor Mobile FCM برای iOS و Android)
-- -----------------------------------------------------------------------------
-- ۱) push_subscriptions: توکن/اشتراک هر دستگاه (مهمان یا کاربر واردشده) با
--    manage_secret_hash برای مدیریت/لغو اشتراک بدون نیاز به حساب کاربری.
-- ۲) push_topic_preferences: علاقه‌مندی هر دستگاه به بخش‌های news/job/classified
--    و فیلترهای دسته/شهر/عبارت.
-- ۳) push_events: هر رویداد انتشار/ارسال دستی به‌صورت تک‌ردیف در صف ثبت می‌شود تا
--    تراکنش انتشار خبر کند نشود؛ با کلید یکتای ضدتکرار روی entity_id.
-- ۴) push_delivery_receipts: جلوگیری از ارسال تکراری هنگام ادامهٔ کار بین
--    بچ‌ها یا پس از ری‌استارت، و نگهداری تاریخچهٔ کوتاه (۳۰ روز).
-- =============================================================================

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash         text NOT NULL UNIQUE,
  platform           text NOT NULL CHECK (platform IN ('web', 'android', 'ios')),
  device_token       text NOT NULL,
  web_subscription   jsonb,
  manage_secret_hash text NOT NULL,
  user_id            bigint REFERENCES users (id) ON DELETE SET NULL,
  locale             text NOT NULL DEFAULT 'fa',
  is_active          boolean NOT NULL DEFAULT true,
  fail_count         smallint NOT NULL DEFAULT 0,
  last_error         text,
  last_seen_at       timestamptz NOT NULL DEFAULT now(),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT push_subscriptions_token_hash_hex
    CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT push_subscriptions_secret_hash_hex
    CHECK (manage_secret_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT push_subscriptions_token_len
    CHECK (length(device_token) BETWEEN 16 AND 2048),
  CONSTRAINT push_subscriptions_fail_nonneg
    CHECK (fail_count >= 0),
  CONSTRAINT push_subscriptions_payload_match
    CHECK (
      (platform = 'web' AND web_subscription IS NOT NULL)
      OR (platform IN ('android', 'ios') AND web_subscription IS NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_active
  ON push_subscriptions (platform, id)
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
  ON push_subscriptions (user_id)
  WHERE user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS push_topic_preferences (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  subscription_id bigint NOT NULL REFERENCES push_subscriptions (id) ON DELETE CASCADE,
  channel         text NOT NULL CHECK (channel IN ('news', 'job', 'classified')),
  category_slug   text,
  city_slug       text,
  q               text,
  is_enabled      boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT push_topic_q_len
    CHECK (q IS NULL OR length(q) BETWEEN 2 AND 60)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_push_topic_preference
  ON push_topic_preferences (
    subscription_id,
    channel,
    coalesce(category_slug, ''),
    coalesce(city_slug, ''),
    coalesce(q, '')
  );

CREATE INDEX IF NOT EXISTS idx_push_topic_match
  ON push_topic_preferences (channel, category_slug, city_slug, subscription_id)
  WHERE is_enabled = true;

CREATE TABLE IF NOT EXISTS push_events (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_type         text NOT NULL CHECK (entity_type IN ('news', 'job', 'classified', 'broadcast')),
  entity_id           bigint,
  trigger_kind        text NOT NULL CHECK (trigger_kind IN ('publish', 'approve', 'broadcast')),
  channel             text NOT NULL CHECK (channel IN ('news', 'job', 'classified', 'all')),
  category_slug       text,
  city_slug           text,
  push_scope          text NOT NULL DEFAULT 'category' CHECK (push_scope IN ('category', 'urgent', 'all')),
  title               text NOT NULL,
  body                text NOT NULL,
  target_url          text NOT NULL,
  image_url           text,
  status              text NOT NULL DEFAULT 'queued'
                      CHECK (status IN ('queued', 'processing', 'completed', 'failed', 'skipped')),
  target_count        integer NOT NULL DEFAULT 0,
  sent_count          integer NOT NULL DEFAULT 0,
  failed_count        integer NOT NULL DEFAULT 0,
  last_error          text,
  created_by_admin_id bigint REFERENCES users (id) ON DELETE SET NULL,
  completed_at        timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT push_events_title_len CHECK (length(title) BETWEEN 2 AND 160),
  CONSTRAINT push_events_body_len CHECK (length(body) BETWEEN 2 AND 400),
  CONSTRAINT push_events_target_url_relative CHECK (target_url ~ '^/[A-Za-z0-9_./?&=%-]*$')
);

-- جلوگیری از ارسال تکراری در ویرایش مجدد یا دابل‌کلیک تأیید خبر/آگهی
CREATE UNIQUE INDEX IF NOT EXISTS uq_push_events_idempotent
  ON push_events (entity_type, entity_id, trigger_kind)
  WHERE entity_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_push_events_queue
  ON push_events (status, created_at ASC, id ASC)
  WHERE status IN ('queued', 'processing');

CREATE TABLE IF NOT EXISTS push_delivery_receipts (
  event_id        bigint NOT NULL REFERENCES push_events (id) ON DELETE CASCADE,
  subscription_id bigint NOT NULL REFERENCES push_subscriptions (id) ON DELETE CASCADE,
  status          text NOT NULL CHECK (status IN ('sent', 'failed', 'deactivated')),
  delivered_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, subscription_id)
);

CREATE INDEX IF NOT EXISTS idx_push_delivery_receipts_delivered
  ON push_delivery_receipts (delivered_at);

CREATE OR REPLACE FUNCTION purge_push_delivery_receipts(retention_days integer DEFAULT 30)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  removed integer;
BEGIN
  DELETE FROM push_delivery_receipts
   WHERE delivered_at < now() - make_interval(days => greatest(1, retention_days));
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;
