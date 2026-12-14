-- ثبت آگهی توسط کاربر (متفرقه/کاری) در جدول‌های خودشان.
--
-- هر ردیف ارسالی از سایت به یک توکن پیگیری عمومی نیاز دارد (مثل ad_requests)
-- و باید نویسنده‌اش را نگه دارد، چون این مسیرها با احراز هویت کار می‌کنند.
-- duplicate_of هم مثل صف تبلیغات، درخواست مشابه را برای بازبین علامت می‌زند
-- بدون اینکه ردیف تازه را حذف یا ادغام کند.

ALTER TABLE classified_ads
  ADD COLUMN IF NOT EXISTS public_token uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS duplicate_of bigint REFERENCES classified_ads (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS user_id bigint REFERENCES users (id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_classified_ads_public_token
  ON classified_ads (public_token);

CREATE INDEX IF NOT EXISTS idx_classified_ads_user
  ON classified_ads (user_id, created_at DESC);

ALTER TABLE job_ads
  ADD COLUMN IF NOT EXISTS public_token uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS duplicate_of bigint REFERENCES job_ads (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS user_id bigint REFERENCES users (id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_job_ads_public_token
  ON job_ads (public_token);

CREATE INDEX IF NOT EXISTS idx_job_ads_user
  ON job_ads (user_id, created_at DESC);
