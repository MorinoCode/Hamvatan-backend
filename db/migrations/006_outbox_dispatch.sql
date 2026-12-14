-- =============================================================================
-- ارسال اعلان‌های صف بازبینی: زمان تلاش بعدی و ایندکس صف
-- =============================================================================
-- dispatcher ردیف‌های queued را با FOR UPDATE SKIP LOCKED برمی‌دارد؛
-- next_attempt_at فاصله‌ی تلاش‌های بعدی (backoff) را نگه می‌دارد.

ALTER TABLE notification_outbox
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- ایندکس جزئی: فقط ردیف‌های در انتظار ارسال، به ترتیب ورود.
CREATE INDEX IF NOT EXISTS idx_notification_outbox_due
  ON notification_outbox (created_at ASC, id ASC)
  WHERE status = 'queued';
