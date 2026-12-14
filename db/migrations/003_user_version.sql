-- نسخه کاربر برای ویرایش هم‌زمان در مدیریت تیم.
ALTER TABLE users ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
