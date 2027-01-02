-- =============================================================================
-- ۰۶۴) نشان‌کردن / ذخیره‌سازی محتوا توسط کاربران واردشده (Bookmarks)
-- =============================================================================

CREATE TABLE IF NOT EXISTS user_bookmarks (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     bigint      NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  target_type text        NOT NULL CHECK (target_type IN ('news', 'job', 'classified', 'business')),
  target_id   bigint      NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT user_bookmarks_unique UNIQUE (user_id, target_type, target_id)
);

CREATE INDEX IF NOT EXISTS idx_user_bookmarks_user_created
  ON user_bookmarks (user_id, created_at DESC, id DESC);

COMMENT ON TABLE user_bookmarks IS 'آیتم‌های ذخیره‌شدهٔ کاربر (خبر، آگهی کاری، آگهی متفرقه، کسب‌وکار)';
