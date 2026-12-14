-- =============================================================================
-- محدودسازی ورود بر اساس حساب (نه فقط IP)
--
-- قفل حساب در `users` فقط برای ایمیل‌های موجود کار می‌کند؛ credential stuffing
-- با ایمیل‌های ناموجود یا از IPهای متنوع از آن رد می‌شد. این جدول شمارنده‌ی
-- کوتاه‌مدت برای هر ایمیل (hash‌شده) نگه می‌دارد و بعد از چند شکست، همان ایمیل
-- را برای مدت کوتاهی قفل می‌کند — مستقل از IP.
-- =============================================================================

CREATE TABLE IF NOT EXISTS login_throttles (
  email_hash     text        PRIMARY KEY,
  failures       integer     NOT NULL DEFAULT 0,
  locked_until   timestamptz,
  first_failure_at timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT login_throttles_hash_format CHECK (email_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT login_throttles_failures_nonneg CHECK (failures >= 0)
);

-- پاک‌سازی دوره‌ای ردیف‌های قدیمی.
CREATE INDEX IF NOT EXISTS login_throttles_updated_at_idx ON login_throttles (updated_at);

COMMENT ON TABLE  login_throttles IS 'شمارنده‌ی شکست ورود و قفل کوتاه بر اساس ایمیل (hash)';
COMMENT ON COLUMN login_throttles.email_hash IS 'SHA-256 ایمیل lowercase؛ ایمیل خام ذخیره نمی‌شود';

CREATE OR REPLACE FUNCTION purge_login_throttles(retain interval DEFAULT interval '7 days')
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  removed integer;
BEGIN
  IF retain < interval '1 day' THEN
    RAISE EXCEPTION 'بازه نگهداشت محدودسازی ورود باید حداقل یک روز باشد';
  END IF;

  DELETE FROM login_throttles
   WHERE updated_at < now() - retain
     AND (locked_until IS NULL OR locked_until < now());
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;

COMMENT ON FUNCTION purge_login_throttles(interval) IS 'حذف ردیف‌های قدیمی محدودسازی ورود؛ پیش‌فرض هفت روز';
