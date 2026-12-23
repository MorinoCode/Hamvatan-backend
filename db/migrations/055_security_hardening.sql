-- =============================================================================
-- ۰۵۵) سخت‌سازی امنیتی: MFA هر نشست، نسخهٔ صف آگهی، زنجیرهٔ audit، پوش، و آمار
-- =============================================================================

-- ۱) ثبت تأیید ۲FA در سطح خود نشست (user_sessions) تا نشست قبل از 2FA هرگز با
-- فعال‌شدن بعدی ترفیع نگیرد.
ALTER TABLE user_sessions
  ADD COLUMN IF NOT EXISTS mfa_verified_at timestamptz NULL;

-- ۲) قفل خوش‌بینانه روی آگهی‌های کاربر تا ویرایش هم‌زمان بین لود بازبین و تأیید
-- از انتشار محتوای بازبینی‌نشده جلوگیری کند.
ALTER TABLE job_ads
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

ALTER TABLE classified_ads
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

-- ۳) ایندکس‌های جزئی برای کوئری سلامت/آمادگی روی ردیف‌های در انتظار بازبینی.
CREATE INDEX IF NOT EXISTS idx_classified_ads_pending_created
  ON classified_ads (created_at ASC)
  WHERE status = 'pending_review';

CREATE INDEX IF NOT EXISTS idx_job_ads_pending_created
  ON job_ads (created_at ASC)
  WHERE status = 'pending_review';

-- ۴) محدودیت طول category در آمار روزانه جست‌وجو.
DELETE FROM search_stats_daily WHERE char_length(category) > 64;
ALTER TABLE search_stats_daily DROP CONSTRAINT IF EXISTS search_stats_daily_category_len;
ALTER TABLE search_stats_daily
  ADD CONSTRAINT search_stats_daily_category_len CHECK (char_length(category) <= 64);

-- ۵) سخت‌سازی نشانی مقصد و قفل lease برای رویدادهای پوش نوتیفیکیشن.
UPDATE push_events SET target_url = '/' WHERE target_url ~ '^//';
ALTER TABLE push_events DROP CONSTRAINT IF EXISTS push_events_target_url_relative;
ALTER TABLE push_events
  ADD CONSTRAINT push_events_target_url_relative
  CHECK (target_url ~ '^/([^/][A-Za-z0-9_./?&=%-]*)?$');

ALTER TABLE push_events
  ADD COLUMN IF NOT EXISTS locked_until timestamptz NULL,
  ADD COLUMN IF NOT EXISTS locked_by text NULL;

CREATE INDEX IF NOT EXISTS idx_push_events_lease
  ON push_events (locked_until)
  WHERE status = 'processing';

-- ۶) امکان ابطال دستی لینک گزارش کمپین.
ALTER TABLE ad_report_links
  ADD COLUMN IF NOT EXISTS revoked_at timestamptz NULL;

-- ۷) نگهداری تک‌تک گزارش‌های تخلف ارسالی بدون بازنویسی شواهد قبلی.
CREATE TABLE IF NOT EXISTS content_report_submissions (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  report_id      bigint NOT NULL REFERENCES content_reports (id) ON DELETE CASCADE,
  reason         text NOT NULL CHECK (reason IN ('scam', 'spam', 'copyright', 'inappropriate', 'other')),
  details        text,
  reporter_email text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_content_report_submissions_report
  ON content_report_submissions (report_id, created_at DESC, id DESC);

-- ۸) ترتیب یکنواخت chain_seq برای زنجیرهٔ audit و پاک‌سازی پیوسته.
ALTER TABLE admin_audit_log
  ADD COLUMN IF NOT EXISTS chain_seq bigint;

WITH numbered AS (
  SELECT id, row_number() OVER (ORDER BY id ASC) AS seq
    FROM admin_audit_log
   WHERE chain_seq IS NULL
),
base AS (
  SELECT coalesce(max(chain_seq), 0) AS max_seq FROM admin_audit_log
)
UPDATE admin_audit_log a
   SET chain_seq = base.max_seq + numbered.seq
  FROM numbered, base
 WHERE a.id = numbered.id;

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_chain_seq
  ON admin_audit_log (chain_seq DESC NULLS LAST, id DESC);

CREATE OR REPLACE FUNCTION admin_audit_chain_trigger()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  previous text;
  next_seq bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(918273645);

  NEW.created_at := coalesce(NEW.created_at, clock_timestamp());

  SELECT chain_hash, coalesce(chain_seq, id)
    INTO previous, next_seq
    FROM admin_audit_log
   ORDER BY chain_seq DESC NULLS LAST, id DESC
   LIMIT 1;

  NEW.chain_seq := coalesce(next_seq, 0) + 1;
  NEW.prev_hash := coalesce(previous, '');
  NEW.chain_hash := admin_audit_chain_hash(
    NEW.prev_hash, NEW.created_at, NEW.actor_user_id, NEW.action, NEW.entity_type,
    NEW.entity_id, NEW.before_data, NEW.after_data, NEW.ip_address, NEW.user_agent
  );

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION audit_chain_broken_count()
RETURNS integer
LANGUAGE sql
STABLE
AS $$
  WITH ordered AS (
    SELECT
      id, prev_hash, chain_hash, created_at, actor_user_id, action, entity_type, entity_id,
      before_data, after_data, ip_address, user_agent,
      lag(chain_hash) OVER (ORDER BY chain_seq ASC NULLS LAST, id ASC) AS previous_row_hash
    FROM admin_audit_log
  )
  SELECT count(*)::int
    FROM ordered
   WHERE chain_hash IS NULL
      OR (previous_row_hash IS NOT NULL AND prev_hash IS DISTINCT FROM previous_row_hash)
      OR chain_hash <> admin_audit_chain_hash(
           prev_hash, created_at, actor_user_id, action, entity_type, entity_id,
           before_data, after_data, ip_address, user_agent
         )
$$;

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

  PERFORM pg_advisory_xact_lock(918273645);

  DELETE FROM admin_audit_log WHERE created_at < now() - retain;

  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;
