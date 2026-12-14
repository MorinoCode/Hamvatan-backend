-- =============================================================================
-- اصلاح payload زنجیره‌ی audit: actor_user_id از hash خارج می‌شود
--
-- `admin_audit_log.actor_user_id` با `ON DELETE SET NULL` تعریف شده است؛ حذف یک
-- کاربر (رویداد عادی و قانونی) مقدار آن را NULL می‌کند و اگر actor داخل hash
-- باشد، زنجیره برای ردیف‌های تاریخی می‌شکند — یعنی هشدار tamper برای عمل
-- مشروع. پس hash فقط محتوای رویداد را می‌پوشاند (action/entity/data/ip/ua/time)
-- و ستون actor همچنان برای نمایش نگه داشته می‌شود.
--
-- در این migration همه‌ی ردیف‌ها با payload جدید دوباره زنجیر می‌شوند.
-- =============================================================================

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

COMMENT ON FUNCTION admin_audit_chain_hash IS
  'hash زنجیره‌ای یک ردیف audit؛ actor عمداً وارد نمی‌شود چون با حذف کاربر NULL می‌شود';

-- بازسازی زنجیره با payload جدید (anchor = رشته‌ی خالی).
ALTER TABLE admin_audit_log DISABLE TRIGGER admin_audit_chain_before_insert;

DO $$
DECLARE
  row_record record;
  previous text := '';
  computed text;
BEGIN
  FOR row_record IN SELECT * FROM admin_audit_log ORDER BY id LOOP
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

ALTER TABLE admin_audit_log ENABLE TRIGGER admin_audit_chain_before_insert;
