-- =============================================================================
-- ۰۰۷) سخت‌سازی پنل: تشخیص درخواست تکراری + نگهداشت تاریخچه تغییرات
-- =============================================================================

-- --- صف بازبینی: علامت‌گذاری درخواست تکراری --------------------------------
-- همان ایمیل + همان جایگاه در ۲۴ ساعت اخیر که رد نشده باشد، به ردیف قبلی
-- ارجاع داده می‌شود تا بازبین دو بار یک کمپین را تأیید نکند.
ALTER TABLE ad_requests
  ADD COLUMN IF NOT EXISTS duplicate_of bigint REFERENCES ad_requests (id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_ad_requests_duplicate_of
  ON ad_requests (duplicate_of)
  WHERE duplicate_of IS NOT NULL;

-- جست‌وجوی «درخواست‌های اخیر همین فرستنده در همین جایگاه» با ایندکس انجام شود.
CREATE INDEX IF NOT EXISTS idx_ad_requests_recent_sender
  ON ad_requests (contact_email, placement_code, created_at DESC);

-- --- نگهداشت تاریخچه تغییرات ----------------------------------------------
-- admin_audit_log بی‌کران رشد نکند؛ فقط ردیف‌های قدیمی‌تر از بازه‌ی نگهداشت
-- حذف می‌شوند و تعداد حذف‌شده برگردانده می‌شود (برای لاگ دوره‌ای).
CREATE OR REPLACE FUNCTION purge_admin_audit_log(retain interval)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  removed integer;
BEGIN
  IF retain < interval '1 day' THEN
    RAISE EXCEPTION 'retention must be at least one day';
  END IF;

  DELETE FROM admin_audit_log
   WHERE created_at < now() - retain;

  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;
