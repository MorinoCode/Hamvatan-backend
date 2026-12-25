-- =============================================================================
-- ۰۵۶) سخت‌سازی چرخهٔ عمر پوش نوتیفیکیشن: سقف تلاش، backoff و پاک‌سازی ایمن رسیدها
-- =============================================================================

ALTER TABLE push_events
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_retry_at timestamptz NULL;

CREATE INDEX IF NOT EXISTS idx_push_events_retry
  ON push_events (next_retry_at ASC NULLS FIRST, created_at ASC, id ASC)
  WHERE status IN ('queued', 'processing');

-- رسیدهای تحویل فقط برای رویدادهای نهایی‌شده (completed/failed/skipped) پاک شوند
-- تا یک رویداد معطل/درصف پس از ۳۰ روز دوباره ارسال نشود.
CREATE OR REPLACE FUNCTION purge_push_delivery_receipts(retention_days integer DEFAULT 30)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  removed integer;
BEGIN
  IF retention_days < 1 THEN
    RAISE EXCEPTION 'retention_days must be >= 1';
  END IF;

  DELETE FROM push_delivery_receipts r
   USING push_events e
   WHERE r.event_id = e.id
     AND e.status IN ('completed', 'failed', 'skipped')
     AND r.delivered_at < now() - make_interval(days => retention_days);

  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;
