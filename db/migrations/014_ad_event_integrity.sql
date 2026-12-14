-- =============================================================================
-- یکپارچگی رویداد تبلیغ
--
-- نمایش/کلیک بدون احراز هویت از هر IP نوشته می‌شود، پس گزارش تبلیغات قابل
-- آلوده‌سازی بود. دو محافظ:
--   ۱) dedupe در پنجره‌ی کوتاه روی (IP، آگهی، جایگاه، نوع) — یک بازدید تکراری
--      یک ردیف است، نه هزار ردیف.
--   ۲) سقف تعداد رویداد هر کمپین در هر روز؛ مازاد ذخیره نمی‌شود و در
--      `ad_event_integrity` شمرده می‌شود تا ناهنجاری در rollup دیده شود.
-- =============================================================================

CREATE TABLE IF NOT EXISTS ad_event_dedupe (
  dedupe_key text        PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ad_event_dedupe_key_format CHECK (dedupe_key ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS ad_event_dedupe_expires_at_idx ON ad_event_dedupe (expires_at);

COMMENT ON TABLE ad_event_dedupe IS 'کلید یکتای رویداد تبلیغ در پنجره‌ی کوتاه برای جلوگیری از شمارش تکراری';

CREATE TABLE IF NOT EXISTS ad_event_integrity (
  campaign_id bigint      NOT NULL REFERENCES ad_campaigns (id) ON DELETE CASCADE,
  day         date        NOT NULL,
  deduped     integer     NOT NULL DEFAULT 0,
  capped      integer     NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (campaign_id, day),
  CONSTRAINT ad_event_integrity_counts_nonneg CHECK (deduped >= 0 AND capped >= 0)
);

COMMENT ON TABLE ad_event_integrity IS 'شمارش رویدادهای تبلیغ رد‌شده (تکراری/بالای سقف روزانه) برای علامت‌گذاری ناهنجاری';

CREATE OR REPLACE FUNCTION purge_ad_event_dedupe()
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  removed integer;
BEGIN
  DELETE FROM ad_event_dedupe WHERE expires_at < now();
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;

COMMENT ON FUNCTION purge_ad_event_dedupe() IS 'حذف کلیدهای منقضی‌شده‌ی dedupe رویداد تبلیغ';
