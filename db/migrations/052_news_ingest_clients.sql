-- =============================================================================
-- ۰۵۲) کلید جدا برای هر ابزار دریافت خبر + ردگیری خبرهای دریافتی
-- -----------------------------------------------------------------------------
-- هر ابزار خودکار کلید خودش را دارد تا بشود جدا باطلش کرد. فقط hash کلید
-- (sha256) ذخیره می‌شود؛ خود کلید یک بار هنگام ساخت به مدیر نشان داده می‌شود.
-- auto_publish: خبر این ابزار بدون بازبینی منتشر شود (پیش‌فرض خاموش).
--
-- روی خبر: ابزار فرستنده، شناسهٔ یکتای خبر نزد همان ابزار (external_id، کلید
-- ضدتکرار)، نام منبع و زبان/تیتر اصلی برای بازبینی ترجمه، و نتیجهٔ بازبینی.
-- =============================================================================

CREATE TABLE IF NOT EXISTS news_ingest_clients (
  id           integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name         text NOT NULL,
  key_hash     text NOT NULL UNIQUE,
  -- چند نویسهٔ اول کلید، فقط برای اینکه مدیر کلیدها را از هم تشخیص دهد.
  key_prefix   text NOT NULL,
  is_active    boolean NOT NULL DEFAULT true,
  auto_publish boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz,
  CONSTRAINT news_ingest_client_name_len CHECK (length(name) BETWEEN 2 AND 80)
);

ALTER TABLE news_articles
  ADD COLUMN IF NOT EXISTS ingest_client_id integer REFERENCES news_ingest_clients (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS external_id text,
  ADD COLUMN IF NOT EXISTS source_name text,
  ADD COLUMN IF NOT EXISTS original_language text,
  ADD COLUMN IF NOT EXISTS original_title text,
  ADD COLUMN IF NOT EXISTS original_published_at timestamptz,
  ADD COLUMN IF NOT EXISTS image_credit text,
  ADD COLUMN IF NOT EXISTS review_note text,
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;

-- یک external_id در هر ابزار یکتاست؛ ارسال دوباره ردیف تکراری نمی‌سازد.
CREATE UNIQUE INDEX IF NOT EXISTS uq_news_ingest_external
  ON news_articles (ingest_client_id, external_id)
  WHERE external_id IS NOT NULL;

-- صف بازبینی پنل همین ردیف‌ها را به ترتیب ورود می‌خواند.
CREATE INDEX IF NOT EXISTS idx_news_pending
  ON news_articles (created_at)
  WHERE status = 'pending';

COMMENT ON TABLE news_ingest_clients IS 'ابزارهای خودکار دریافت خبر؛ هر کدام کلید جدا (فقط hash ذخیره می‌شود)';
COMMENT ON COLUMN news_articles.external_id IS 'شناسهٔ یکتای خبر نزد ابزار فرستنده (ضدتکرار)';
COMMENT ON COLUMN news_articles.review_note IS 'دلیل رد خبر در صف بازبینی';
