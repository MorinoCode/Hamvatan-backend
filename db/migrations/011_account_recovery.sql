-- =============================================================================
-- بازیابی حساب: توکن یک‌بارمصرف «فراموشی رمز» و «تأیید ایمیل»
--
-- قواعد امنیتی در خود دیتابیس:
--   ۱) فقط SHA-256 توکن ذخیره می‌شود؛ توکن خام فقط در لینک ایمیل است.
--   ۲) توکن یک‌بارمصرف است: مصرف با UPDATE شرطی (consumed_at IS NULL) انجام
--      می‌شود، پس دو درخواست هم‌زمان نمی‌توانند یک توکن را دو بار مصرف کنند.
--   ۳) با حذف کاربر، توکن‌هایش هم می‌روند (ON DELETE CASCADE).
-- =============================================================================

CREATE TABLE IF NOT EXISTS account_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  purpose     text        NOT NULL,
  token_hash  text        NOT NULL,
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  ip_address  inet,

  CONSTRAINT account_tokens_purpose_valid
    CHECK (purpose IN ('password_reset', 'email_verification')),
  CONSTRAINT account_tokens_hash_format
    CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT account_tokens_expiry_order
    CHECK (expires_at > created_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS account_tokens_hash_key ON account_tokens (token_hash);

-- «آخرین توکن معتبر این کاربر برای این هدف» و محدودیت ارسال دوباره.
CREATE INDEX IF NOT EXISTS account_tokens_user_purpose_idx
  ON account_tokens (user_id, purpose, created_at DESC);

COMMENT ON TABLE  account_tokens IS 'توکن‌های یک‌بارمصرف بازیابی رمز و تأیید ایمیل؛ فقط hash ذخیره می‌شود';
COMMENT ON COLUMN account_tokens.token_hash IS 'SHA-256 هگز توکن ارسال‌شده در ایمیل';

CREATE OR REPLACE FUNCTION purge_account_tokens(retain interval DEFAULT interval '7 days')
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  removed integer;
BEGIN
  IF retain < interval '1 day' THEN
    RAISE EXCEPTION 'بازه نگهداشت توکن‌ها باید حداقل یک روز باشد';
  END IF;

  DELETE FROM account_tokens
   WHERE (consumed_at IS NOT NULL AND consumed_at < now() - retain)
      OR expires_at < now() - retain;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;

COMMENT ON FUNCTION purge_account_tokens(interval) IS 'حذف توکن‌های مصرف‌شده/منقضی؛ پیش‌فرض هفت روز';
