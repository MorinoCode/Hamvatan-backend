-- پشتیبانی از گزارش تخلف برای پروفایل کسب‌وکارها (`business`) مطابق الزامات UGC.
--
-- قید CHECK موجود روی ستون `target_type` (با نام پیش‌فرض یا سفارشی) به‌صورت
-- idempotent بازسازی می‌شود تا چهار نوع `classified`، `job`، `news` و `business`
-- مجاز باشند.

DO $$
DECLARE
  constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT con.conname
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
     WHERE rel.relname = 'content_reports'
       AND con.contype = 'c'
       AND pg_get_constraintdef(con.oid) LIKE '%target_type%'
  LOOP
    EXECUTE format('ALTER TABLE content_reports DROP CONSTRAINT %I', constraint_name);
  END LOOP;

  ALTER TABLE content_reports
    ADD CONSTRAINT content_reports_target_type_check
    CHECK (target_type IN ('classified', 'job', 'news', 'business'));
END $$;
