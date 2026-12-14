-- گزارش تخلف کاربر و صف رسیدگی.
--
-- هر گزارش به یک محتوای عمومی (خبر، آگهی کاری یا متفرقه) اشاره می‌کند و
-- داده‌های آن را در لحظهٔ ثبت snapshot می‌کند؛ اگر بعداً محتوا ویرایش یا
-- برداشته شود، بازبین هنوز عنوان/نشانی اصلی را می‌بیند.
--
-- یک ردیف برای هر محتوا نگه داشته می‌شود: گزارش‌های تکراری report_count را
-- بالا می‌برند و گزارش تازه پس از بسته‌شدن، همان ردیف را دوباره باز می‌کند.
-- حذف محتوا همیشه soft است (news → archived، آگهی → rejected)؛ ردیف پاک نمی‌شود.

CREATE TABLE IF NOT EXISTS content_reports (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  target_type     text NOT NULL CHECK (target_type IN ('classified', 'job', 'news')),
  target_id       bigint NOT NULL,
  target_slug     text,
  target_title    text NOT NULL,
  target_url      text,
  reason          text NOT NULL CHECK (reason IN ('scam', 'spam', 'copyright', 'inappropriate', 'other')),
  details         text,
  reporter_email  text,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  action_taken    text CHECK (action_taken IN ('none', 'removed')),
  report_count    integer NOT NULL DEFAULT 1 CHECK (report_count > 0),
  resolution_note text,
  resolved_at     timestamptz,
  resolved_by     bigint REFERENCES users (id) ON DELETE SET NULL,
  first_reported_at timestamptz NOT NULL DEFAULT now(),
  last_reported_at  timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT content_reports_target_unique UNIQUE (target_type, target_id)
);

-- صف پیش‌فرض: گزارش‌های باز، تازه‌ترین آخرین گزارش اول.
CREATE INDEX IF NOT EXISTS idx_content_reports_open_queue
  ON content_reports (last_reported_at DESC)
  WHERE status = 'open';

-- تاریخچهٔ یک محتوای مشخص (مثلاً بعد از برداشتن، برای بررسی دوباره).
CREATE INDEX IF NOT EXISTS idx_content_reports_target
  ON content_reports (target_type, target_id);
