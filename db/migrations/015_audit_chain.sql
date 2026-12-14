-- =============================================================================
-- tamper-evidence برای audit log
--
-- audit فقط append داشت و پاک‌سازی دوره‌ای؛ اگر کسی با دسترسی DB ردیفی را عوض
-- یا حذف می‌کرد، معلوم نمی‌شد. حالا هر ردیف hash زنجیره‌ای دارد:
--   chain_hash = sha256(prev_hash | created_at | actor | action | entity | data | ip | ua)
-- یک ردیف عوض‌شده یا جابه‌جا‌شده، hash خودش یا prev_hash ردیف بعد را می‌شکند و
-- `audit_chain_broken_count()` آن را می‌شمارد (job روزانه → متریک → هشدار).
-- =============================================================================

ALTER TABLE admin_audit_log ADD COLUMN IF NOT EXISTS prev_hash  text;
ALTER TABLE admin_audit_log ADD COLUMN IF NOT EXISTS chain_hash text;

COMMENT ON COLUMN admin_audit_log.prev_hash  IS 'hash زنجیره‌ای ردیف قبلی (رشته‌ی خالی برای اولین ردیف)';
COMMENT ON COLUMN admin_audit_log.chain_hash IS 'hash محتوای همین ردیف به‌همراه prev_hash';

CREATE OR REPLACE FUNCTION admin_audit_chain_hash(
  p_prev        text,
  p_created_at  timestamptz,
  p_actor       bigint,
  p_action      text,
  p_entity_type text,
  p_entity_id   text,
  p_before      jsonb,
  p_after       jsonb,
  p_ip          inet,
  p_user_agent  text
)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT encode(
           sha256(convert_to(
             coalesce(p_prev, '') || '|' ||
             to_char(p_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') || '|' ||
             coalesce(p_actor::text, '') || '|' ||
             coalesce(p_action, '') || '|' ||
             coalesce(p_entity_type, '') || '|' ||
             coalesce(p_entity_id, '') || '|' ||
             coalesce(p_before::text, '') || '|' ||
             coalesce(p_after::text, '') || '|' ||
             coalesce(p_ip::text, '') || '|' ||
             coalesce(p_user_agent, ''),
             'UTF8'
           )),
           'hex'
         )
$$;

COMMENT ON FUNCTION admin_audit_chain_hash IS 'محاسبه‌ی hash زنجیره‌ای یک ردیف audit (قابل بازمحاسبه برای بررسی)';

CREATE OR REPLACE FUNCTION admin_audit_chain_trigger()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  previous text;
BEGIN
  -- زنجیره فقط با ترتیب سریال معنا دارد؛ نوشتن audit نادر است، پس قفل ارزان است.
  PERFORM pg_advisory_xact_lock(918273645);

  NEW.created_at := coalesce(NEW.created_at, now());

  SELECT chain_hash INTO previous FROM admin_audit_log ORDER BY id DESC LIMIT 1;

  NEW.prev_hash := coalesce(previous, '');
  NEW.chain_hash := admin_audit_chain_hash(
    NEW.prev_hash, NEW.created_at, NEW.actor_user_id, NEW.action, NEW.entity_type,
    NEW.entity_id, NEW.before_data, NEW.after_data, NEW.ip_address, NEW.user_agent
  );

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS admin_audit_chain_before_insert ON admin_audit_log;
CREATE TRIGGER admin_audit_chain_before_insert
  BEFORE INSERT ON admin_audit_log
  FOR EACH ROW
  EXECUTE FUNCTION admin_audit_chain_trigger();

-- ردیف‌های موجود: زنجیره از قدیمی‌ترین ردیف بازسازی می‌شود (anchor = رشته‌ی خالی).
DO $$
DECLARE
  row_record record;
  previous text := '';
  computed text;
BEGIN
  FOR row_record IN
    SELECT * FROM admin_audit_log WHERE chain_hash IS NULL ORDER BY id
  LOOP
    computed := admin_audit_chain_hash(
      previous,
      row_record.created_at,
      row_record.actor_user_id,
      row_record.action,
      row_record.entity_type,
      row_record.entity_id,
      row_record.before_data,
      row_record.after_data,
      row_record.ip_address,
      row_record.user_agent
    );

    UPDATE admin_audit_log SET prev_hash = previous, chain_hash = computed WHERE id = row_record.id;
    previous := computed;
  END LOOP;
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
      lag(chain_hash) OVER (ORDER BY id) AS previous_row_hash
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

COMMENT ON FUNCTION audit_chain_broken_count() IS 'تعداد ردیف‌های audit که زنجیره‌ی hash آن‌ها نمی‌خواند (۰ = سالم)';
