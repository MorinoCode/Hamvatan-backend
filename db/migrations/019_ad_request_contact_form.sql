-- فرم عمومی تبلیغات از «ساخت آگهی» به «درخواست تماس» تبدیل شد: کاربر فقط نام،
-- شرکت، تلفن/ایمیل و پیام می‌فرستد و جایگاه/قالب بعد از تماس در پنل تعیین می‌شود.
-- بنابراین فیلدهای مرتبط با جایگاه و کریتیو باید بتوانند خالی بمانند.

ALTER TABLE ad_requests
  ADD COLUMN IF NOT EXISTS contact_phone text,
  ADD COLUMN IF NOT EXISTS message text;

ALTER TABLE ad_requests
  ALTER COLUMN contact_email DROP NOT NULL,
  ALTER COLUMN placement_code DROP NOT NULL,
  ALTER COLUMN type DROP NOT NULL,
  ALTER COLUMN target_url DROP NOT NULL;

-- قیدهای قبلی فقط برای درخواست‌های کامل معنا داشتند.
ALTER TABLE ad_requests DROP CONSTRAINT IF EXISTS ad_request_banner_needs_image;
ALTER TABLE ad_requests DROP CONSTRAINT IF EXISTS ad_request_card_needs_title;
ALTER TABLE ad_requests DROP CONSTRAINT IF EXISTS ad_request_email_format;
ALTER TABLE ad_requests DROP CONSTRAINT IF EXISTS ad_request_target_url_http;
-- روی دیتابیس تازه این قیدها از baseline آمده‌اند؛ اجرای دوباره باید بی‌خطر باشد.
ALTER TABLE ad_requests DROP CONSTRAINT IF EXISTS ad_request_contact_present;
ALTER TABLE ad_requests DROP CONSTRAINT IF EXISTS ad_request_phone_length;
ALTER TABLE ad_requests DROP CONSTRAINT IF EXISTS ad_request_message_length;

ALTER TABLE ad_requests
  ADD CONSTRAINT ad_request_email_format
    CHECK (
      contact_email IS NULL
      OR (contact_email = lower(contact_email)
          AND char_length(contact_email) BETWEEN 6 AND 254
          AND contact_email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]{2,}$')
    ),
  ADD CONSTRAINT ad_request_target_url_http
    CHECK (target_url IS NULL OR target_url ~* '^https?://'),
  -- حداقل یکی از راه‌های تماس باید ثبت شده باشد.
  ADD CONSTRAINT ad_request_contact_present
    CHECK (NULLIF(btrim(contact_email), '') IS NOT NULL OR NULLIF(btrim(contact_phone), '') IS NOT NULL),
  ADD CONSTRAINT ad_request_phone_length
    CHECK (contact_phone IS NULL OR char_length(contact_phone) BETWEEN 6 AND 32),
  ADD CONSTRAINT ad_request_message_length
    CHECK (message IS NULL OR char_length(message) <= 1000);

COMMENT ON COLUMN ad_requests.contact_phone IS 'شماره تماس درخواست‌دهنده؛ حداقل یکی از تلفن یا ایمیل لازم است';
COMMENT ON COLUMN ad_requests.message IS 'پیام اختیاری درخواست‌دهنده از فرم عمومی';