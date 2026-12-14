-- =============================================================================
-- شمارنده‌ی مشترک rate limit — برای اجرای چند نمونه API
--
-- پیش‌فرض `memory` است: هر پروسه شمارنده‌ی خودش را دارد، پس با N نمونه سقف
-- عملاً N برابر می‌شود و ری‌استارت شمارنده را صفر می‌کند. با
-- `RATE_LIMIT_STORE=postgres` همه‌ی نمونه‌ها یک شمارنده‌ی اتمیک دارند.
--
-- کلیدها hash شده‌اند (نه IP/شناسه کاربر خام) و namespace همان مسیر است، پس
-- سهمیه‌ی هر مسیر مستقل می‌ماند.
-- =============================================================================

CREATE TABLE IF NOT EXISTS rate_limit_counters (
  namespace  text        NOT NULL,
  bucket_key text        NOT NULL,
  hits       integer     NOT NULL DEFAULT 0,
  reset_at   timestamptz NOT NULL,

  CONSTRAINT rate_limit_counters_hits_nonneg CHECK (hits >= 0),
  PRIMARY KEY (namespace, bucket_key)
);

-- پاک‌سازی دوره‌ای فقط روی همین ایندکس می‌گردد.
CREATE INDEX IF NOT EXISTS rate_limit_counters_reset_at_idx ON rate_limit_counters (reset_at);

COMMENT ON TABLE  rate_limit_counters IS 'شمارنده‌ی rate limit (پنجره‌ی ثابت)؛ namespace = مسیر، bucket_key = hash هویت';
COMMENT ON COLUMN rate_limit_counters.bucket_key IS 'hash هویت (کاربر/آدرس)، نه مقدار خام';

-- حذف پنجره‌های تمام‌شده تا جدول بی‌کران رشد نکند.
CREATE OR REPLACE FUNCTION purge_rate_limit_counters(retain interval DEFAULT interval '1 day')
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  removed integer;
BEGIN
  IF retain < interval '1 minute' THEN
    RAISE EXCEPTION 'بازه نگهداشت شمارنده باید حداقل یک دقیقه باشد';
  END IF;

  DELETE FROM rate_limit_counters
   WHERE reset_at < now() - retain;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;

COMMENT ON FUNCTION purge_rate_limit_counters(interval) IS 'حذف پنجره‌های تمام‌شده‌ی rate limit؛ پیش‌فرض یک روز';
