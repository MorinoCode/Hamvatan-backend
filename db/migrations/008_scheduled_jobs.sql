-- =============================================================================
-- ۰۰۸) زمان‌بندی پایدار + چرخه عمر پارتیشن‌ها
-- -----------------------------------------------------------------------------
-- چرا در دیتابیس و نه setInterval؟
--   * ری‌استارت سرویس timer را صفر می‌کند و اجرای ازدست‌رفته جبران نمی‌شود.
--   * با چند نمونه API، هر نمونه timer جدا اجرا می‌کند و کار تکراری/هم‌زمان می‌شود.
-- اینجا وضعیت هر job در جدول می‌ماند، هر اجرا با lease قفل می‌شود
-- (SKIP LOCKED) و next_run_at بعد از پایان اجرا جلو می‌رود؛ پس ری‌استارت،
-- نمونه دوم و اجرای نیمه‌کاره همه قابل بازیابی‌اند.
-- =============================================================================

CREATE TABLE IF NOT EXISTS scheduled_jobs (
  name              text        PRIMARY KEY,
  interval_seconds  integer     NOT NULL CHECK (interval_seconds >= 5),
  enabled           boolean     NOT NULL DEFAULT true,
  next_run_at       timestamptz NOT NULL DEFAULT now(),
  last_started_at   timestamptz,
  last_finished_at  timestamptz,
  last_status       text        CHECK (last_status IN ('ok', 'failed')),
  last_duration_ms  integer     CHECK (last_duration_ms IS NULL OR last_duration_ms >= 0),
  last_error        text,
  locked_until      timestamptz,
  locked_by         text,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_scheduled_jobs_due
  ON scheduled_jobs (next_run_at)
  WHERE enabled;

-- interval این ردیف‌ها فقط مقدار اولیه است؛ scheduler در استارتاپ آن را با
-- config هم‌خوان می‌کند و next_run_at را دست نمی‌زند (وضعیت پایدار می‌ماند).
INSERT INTO scheduled_jobs (name, interval_seconds) VALUES
  ('session_purge',   21600),
  ('outbox_dispatch',    60),
  ('expiry_sweep',     3600),
  ('audit_retention', 86400),
  ('ad_rollup',       86400),
  ('ad_partitions',   86400)
ON CONFLICT (name) DO NOTHING;

-- گرفتن jobهای سررسیده با lease. اگر lease اجرای قبلی تمام شده باشد، آن اجرا
-- مرده است: وضعیت failed ثبت می‌شود تا سیگنال عملیاتی واقعی بدهد.
CREATE OR REPLACE FUNCTION claim_due_scheduled_jobs(
  p_worker        text,
  p_limit         integer DEFAULT 5,
  p_lease_seconds integer DEFAULT 300,
  p_names         text[] DEFAULT NULL
)
RETURNS TABLE (job_name text, interval_seconds integer)
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_worker IS NULL OR length(btrim(p_worker)) = 0 THEN
    RAISE EXCEPTION 'worker id is required';
  END IF;
  IF p_lease_seconds < 10 THEN
    RAISE EXCEPTION 'lease must be at least 10 seconds';
  END IF;

  UPDATE scheduled_jobs
     SET last_status = 'failed',
         last_error = 'lease expired before finish',
         last_finished_at = now(),
         locked_until = NULL,
         locked_by = NULL
   WHERE locked_until IS NOT NULL
     AND locked_until < now()
     AND (p_names IS NULL OR name = ANY(p_names));

  RETURN QUERY
  WITH claimed AS (
    UPDATE scheduled_jobs j
       SET locked_until = now() + make_interval(secs => p_lease_seconds),
           locked_by = p_worker,
           last_started_at = now()
     WHERE j.name IN (
             SELECT name
               FROM scheduled_jobs
              WHERE enabled
                AND next_run_at <= now()
                AND (locked_until IS NULL OR locked_until < now())
                AND (p_names IS NULL OR name = ANY(p_names))
              ORDER BY next_run_at
              LIMIT greatest(p_limit, 1)
                FOR UPDATE SKIP LOCKED
           )
    RETURNING j.name, j.interval_seconds
  )
  SELECT claimed.name, claimed.interval_seconds FROM claimed;
END;
$$;

-- پایان یک اجرا: نتیجه، مدت، پاک‌کردن lease و زمان اجرای بعدی.
CREATE OR REPLACE FUNCTION finish_scheduled_job(
  p_name        text,
  p_status      text,
  p_duration_ms integer,
  p_error       text DEFAULT NULL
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
   WHERE name = p_name;

  RETURN FOUND;
END;
$$;

-- -----------------------------------------------------------------------------
-- چرخه عمر پارتیشن‌های ad_impressions / ad_clicks
-- -----------------------------------------------------------------------------

-- ساخت پارتیشن ماه جاری تا چند ماه آینده (idempotent) و برگرداندن تعداد ساخته‌شده.
CREATE OR REPLACE FUNCTION ensure_ad_event_partitions(p_months_ahead integer DEFAULT 3)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  before_count  integer;
  after_count   integer;
  offset_months integer;
BEGIN
  IF p_months_ahead < 1 OR p_months_ahead > 24 THEN
    RAISE EXCEPTION 'months ahead must be between 1 and 24';
  END IF;

  SELECT count(*) INTO before_count
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
   WHERE p.relname IN ('ad_impressions', 'ad_clicks')
     AND c.relname ~ '^ad_(impressions|clicks)_[0-9]{4}_[0-9]{2}$';

  FOR offset_months IN 0..p_months_ahead LOOP
    PERFORM ensure_ad_event_partition((now() + make_interval(months => offset_months))::date);
  END LOOP;

  SELECT count(*) INTO after_count
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_class p ON p.oid = i.inhparent
   WHERE p.relname IN ('ad_impressions', 'ad_clicks')
     AND c.relname ~ '^ad_(impressions|clicks)_[0-9]{4}_[0-9]{2}$';

  RETURN after_count - before_count;
END;
$$;

-- حذف پارتیشن‌های قدیمی‌تر از بازه نگهداشت. قید ایمنی: ماهی که رویداد دارد
-- ولی هیچ ردیف rollup در ad_stats_daily ندارد حذف نمی‌شود؛ وگرنه گزارش
-- فروش با از‌دست‌رفتن رویدادهای خام بی‌صدا صفر می‌شود.
CREATE OR REPLACE FUNCTION drop_old_ad_event_partitions(
  p_retain_days integer DEFAULT 180,
  p_months      text[] DEFAULT NULL
)
RETURNS TABLE (dropped text[], skipped_unrolled text[])
LANGUAGE plpgsql
AS $$
DECLARE
  cutoff           timestamptz;
  suffix           text;
  month_start      date;
  month_end        date;
  has_rows         boolean;
  has_stats        boolean;
  target           text;
  result_dropped   text[] := ARRAY[]::text[];
  result_skipped   text[] := ARRAY[]::text[];
BEGIN
  IF p_retain_days < 30 THEN
    RAISE EXCEPTION 'retention must be at least 30 days';
  END IF;

  cutoff := now() - make_interval(days => p_retain_days);

  FOR suffix IN
    SELECT DISTINCT substring(c.relname from '([0-9]{4}_[0-9]{2})$')
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_class p ON p.oid = i.inhparent
     WHERE p.relname IN ('ad_impressions', 'ad_clicks')
       AND c.relname ~ '^ad_(impressions|clicks)_[0-9]{4}_[0-9]{2}$'
       AND (p_months IS NULL OR substring(c.relname from '([0-9]{4}_[0-9]{2})$') = ANY (p_months))
     ORDER BY 1
  LOOP
    month_start := to_date(suffix, 'YYYY_MM');
    month_end := (month_start + interval '1 month')::date;
    CONTINUE WHEN month_end > cutoff;

    SELECT EXISTS (
             SELECT 1 FROM ad_stats_daily s
              WHERE s.day >= month_start
                AND s.day < month_end
           ) INTO has_stats;

    SELECT EXISTS (
             SELECT 1 FROM ad_impressions
              WHERE occurred_at >= month_start
                AND occurred_at < month_end
           )
        OR EXISTS (
             SELECT 1 FROM ad_clicks
              WHERE occurred_at >= month_start
                AND occurred_at < month_end
           ) INTO has_rows;

    IF has_rows AND NOT has_stats THEN
      result_skipped := array_append(result_skipped, suffix);
      CONTINUE;
    END IF;

    FOREACH target IN ARRAY ARRAY['ad_impressions_' || suffix, 'ad_clicks_' || suffix] LOOP
      IF to_regclass(target) IS NOT NULL THEN
        EXECUTE format('DROP TABLE %I', target);
        result_dropped := array_append(result_dropped, target);
      END IF;
    END LOOP;
  END LOOP;

  RETURN QUERY SELECT result_dropped, result_skipped;
END;
$$;

-- خلاصه پارتیشن‌ها برای پایش عملیاتی (GET /api/admin/maintenance).
CREATE OR REPLACE FUNCTION ad_event_partition_status()
RETURNS TABLE (
  month              text,
  impressions_exists boolean,
  clicks_exists      boolean,
  has_stats          boolean
)
LANGUAGE sql
STABLE
AS $$
  WITH parts AS (
    SELECT DISTINCT substring(c.relname from '([0-9]{4}_[0-9]{2})$') AS month
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_class p ON p.oid = i.inhparent
     WHERE p.relname IN ('ad_impressions', 'ad_clicks')
       AND c.relname ~ '^ad_(impressions|clicks)_[0-9]{4}_[0-9]{2}$'
  )
  SELECT parts.month,
         to_regclass('ad_impressions_' || parts.month) IS NOT NULL,
         to_regclass('ad_clicks_' || parts.month) IS NOT NULL,
         EXISTS (
           SELECT 1 FROM ad_stats_daily s
            WHERE s.day >= to_date(parts.month, 'YYYY_MM')
              AND s.day < (to_date(parts.month, 'YYYY_MM') + interval '1 month')
         )
    FROM parts
   ORDER BY parts.month;
$$;
