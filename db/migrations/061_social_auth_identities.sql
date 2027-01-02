-- =============================================================================
-- ۰۶۱) احراز هویت با Google و Apple (user_identities + امکان حساب بدون رمز)
-- =============================================================================

-- حساب‌هایی که فقط با Google یا Apple ساخته می‌شوند نیازی به رمز عبور محلی
-- ندارند؛ NULL یعنی ورود با رمز غیرفعال است تا کاربر با «فراموشی رمز» رمز بسازد.
ALTER TABLE users
  ALTER COLUMN password_hash DROP NOT NULL;

CREATE TABLE IF NOT EXISTS user_identities (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id          bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  provider         text        NOT NULL CHECK (provider IN ('google', 'apple')),
  provider_user_id text        NOT NULL CHECK (char_length(provider_user_id) BETWEEN 1 AND 255),
  provider_email   text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_login_at    timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT user_identities_provider_sub_unique UNIQUE (provider, provider_user_id)
);

CREATE INDEX IF NOT EXISTS idx_user_identities_user_id
  ON user_identities (user_id);

COMMENT ON TABLE user_identities IS 'هویت‌های خارجی متصل به حساب کاربری (Google و Apple بر پایهٔ sub پایدار)';
