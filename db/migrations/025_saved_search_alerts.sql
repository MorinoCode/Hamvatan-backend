-- هشدار جست‌وجوی ذخیره‌شده: «هر آگهی جدید در دستهٔ X با کلمهٔ Y».
--
-- آگهی‌دهنده/کارجو بدون حساب کاربری ثبت می‌کند (مثل فرم آگهی مهمان) و برای
-- مدیریت/لغو، یک توکن غیرقابل‌حدس در ایمیل می‌گیرد؛ هیچ ایمیل یا توکنی در
-- پاسخ API عمومی برنمی‌گردد. ردیف با اولین ثبت فعال است و dispatcher هر چند
-- دقیقه آگهی‌های منتشرشدهٔ تازه را با همین فیلترها تطبیق می‌دهد.

CREATE TABLE IF NOT EXISTS saved_search_alerts (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email            text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('job', 'classified')),
  category_slug    text,
  q                text,
  public_token     uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  status           text NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active', 'unsubscribed')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_checked_at  timestamptz,
  last_notified_at timestamptz,

  CONSTRAINT saved_search_alerts_email_length
    CHECK (length(email) BETWEEN 6 AND 254),
  CONSTRAINT saved_search_alerts_q_length
    CHECK (q IS NULL OR length(q) BETWEEN 2 AND 60),
  -- هشدار بدون هیچ فیلتری یعنی «همهٔ آگهی‌ها» و صف ایمیل را پر می‌کند.
  CONSTRAINT saved_search_alerts_has_filter
    CHECK (category_slug IS NOT NULL OR q IS NOT NULL)
);

-- یک هشدار فعال برای هر (ایمیل، نوع، دسته، عبارت)؛ ثبت دوباره همان فیلترها
-- ردیف تازه نمی‌سازد (همان لینک مدیریت معتبر می‌ماند).
CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_search_alerts_unique_active
  ON saved_search_alerts (email, kind, coalesce(category_slug, ''), coalesce(q, ''))
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_saved_search_alerts_due
  ON saved_search_alerts (status, last_checked_at NULLS FIRST, id)
  WHERE status = 'active';
