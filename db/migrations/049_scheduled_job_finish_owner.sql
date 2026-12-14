-- =============================================================================
-- ۰۴۹) پایان job فقط توسط صاحب lease
-- -----------------------------------------------------------------------------
-- اگر اجرایی بیش از lease طول بکشد، claim بعدی آن را «failed» می‌کند و نمونهٔ
-- دیگری همان job را از نو claim می‌کند. پایان دیرهنگامِ اجرای قدیمی نباید
-- lease اجرای تازه را پاک کند و next_run_at را جلو ببرد؛ وگرنه نمونهٔ سوم هم
-- هم‌زمان همان job را می‌گیرد. p_worker = NULL رفتار قبلی را نگه می‌دارد.
-- =============================================================================

DROP FUNCTION IF EXISTS finish_scheduled_job(text, text, integer, text);

CREATE OR REPLACE FUNCTION finish_scheduled_job(
  p_name        text,
  p_status      text,
  p_duration_ms integer,
  p_error       text DEFAULT NULL,
  p_worker      text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_status NOT IN ('ok', 'failed') THEN
    RAISE EXCEPTION 'status must be ok or failed';
  END IF;

  UPDATE scheduled_jobs
     SET last_status = p_status,
         last_finished_at = now(),
         last_duration_ms = greatest(coalesce(p_duration_ms, 0), 0),
         last_error = CASE
                        WHEN p_status = 'failed' THEN left(coalesce(p_error, 'unknown error'), 2000)
                        ELSE NULL
                      END,
         next_run_at = now() + make_interval(secs => interval_seconds),
         locked_until = NULL,
         locked_by = NULL
   WHERE name = p_name
     -- lease منقضی‌شده و آزادشده (NULL) هنوز می‌تواند نتیجه را ثبت کند؛ lease زندهٔ دیگری نه.
     AND (p_worker IS NULL OR locked_by IS NULL OR locked_by = p_worker);

  RETURN FOUND;
END;
$$;
