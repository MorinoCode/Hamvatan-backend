-- =============================================================================
-- ظرفیت، صف انتظار، مبلغ توافقی و لینک گزارش آگهی‌دهنده
--
-- این مهاجرت چهار چیز را به جریان تبلیغات اضافه می‌کند:
--   ۱) قیمت پایه هر جایگاه برای پیشنهاد قیمت هنگام تأیید.
--   ۲) مبلغ توافق‌شده روی درخواست (مبنای گزارش درآمد، نه حدس).
--   ۳) صف انتظار جایگاه‌های تک‌ظرفیتی؛ آگهی وقتی جا خالی شد خودکار فعال می‌شود.
--   ۴) لینک گزارش قابل ارسال با توکن یکتا و انقضا.
-- =============================================================================

ALTER TABLE ad_placements
  ADD COLUMN IF NOT EXISTS base_price numeric(12, 2);

ALTER TABLE ad_placements
  DROP CONSTRAINT IF EXISTS ad_placement_base_price_nonneg;
ALTER TABLE ad_placements
  ADD CONSTRAINT ad_placement_base_price_nonneg
  CHECK (base_price IS NULL OR base_price >= 0);

COMMENT ON COLUMN ad_placements.base_price IS 'قیمت پایه پیشنهادی هر دوره برای این جایگاه (کرون)';

ALTER TABLE ad_requests
  ADD COLUMN IF NOT EXISTS agreed_amount numeric(12, 2),
  ADD COLUMN IF NOT EXISTS last_reminder_at timestamptz;

ALTER TABLE ad_requests
  DROP CONSTRAINT IF EXISTS ad_request_agreed_amount_nonneg;
ALTER TABLE ad_requests
  ADD CONSTRAINT ad_request_agreed_amount_nonneg
  CHECK (agreed_amount IS NULL OR agreed_amount >= 0);

COMMENT ON COLUMN ad_requests.agreed_amount IS 'مبلغ توافق‌شده با آگهی‌دهنده؛ مبنای گزارش درآمد';
COMMENT ON COLUMN ad_requests.last_reminder_at IS 'آخرین یادآوری SLA برای درخواست باز';

-- ---- صف انتظار جایگاه ------------------------------------------------------
-- وقتی جایگاه پر است، آگهی حذف نمی‌شود؛ در صف می‌ماند و با آزاد شدن ظرفیت
-- (پایان کمپین یا خاموش‌شدن آگهی دیگر) توسط job خودکار فعال می‌شود.
CREATE TABLE IF NOT EXISTS ad_placement_waitlist (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  creative_id  bigint   NOT NULL REFERENCES ad_creatives (id) ON DELETE CASCADE,
  placement_id smallint NOT NULL REFERENCES ad_placements (id) ON DELETE CASCADE,
  campaign_id  bigint   NOT NULL REFERENCES ad_campaigns (id) ON DELETE CASCADE,
  status       text     NOT NULL DEFAULT 'waiting'
               CHECK (status IN ('waiting', 'activated', 'cancelled')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz,

  CONSTRAINT ad_placement_waitlist_unique UNIQUE (creative_id, placement_id)
);

CREATE INDEX IF NOT EXISTS idx_ad_waitlist_waiting
  ON ad_placement_waitlist (requested_at)
  WHERE status = 'waiting';

COMMENT ON TABLE ad_placement_waitlist IS 'صف انتظار جایگاه پر؛ فعال‌سازی خودکار با آزاد شدن ظرفیت';

-- ---- لینک گزارش آگهی‌دهنده --------------------------------------------------
-- فقط هش توکن ذخیره می‌شود؛ خود توکن یک بار در پاسخ ساخت برمی‌گردد.
CREATE TABLE IF NOT EXISTS ad_report_links (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash  text   NOT NULL UNIQUE,
  campaign_id bigint NOT NULL REFERENCES ad_campaigns (id) ON DELETE CASCADE,
  days        smallint NOT NULL DEFAULT 30 CHECK (days BETWEEN 1 AND 366),
  expires_at  timestamptz NOT NULL,
  created_by  bigint REFERENCES users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ad_report_link_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS idx_ad_report_links_expiry ON ad_report_links (expires_at);

COMMENT ON TABLE ad_report_links IS 'لینک گزارش عمومی کمپین برای ارسال به آگهی‌دهنده؛ هش توکن + انقضا';

-- ---- نقش مالی ---------------------------------------------------------------
-- بازبین (moderator) داده تجاری نمی‌بیند؛ نقش finance فقط گزارش/آمار می‌بیند.
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'finance';
