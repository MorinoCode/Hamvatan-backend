-- تبلیغ‌ها باید بتوانند حداقل با یک متن یا تصویر منتشر شوند و همهٔ فیلدها
-- (تصویر، عنوان، زیرنویس، لینک) اختیاری‌اند؛ پس قیدهای اجباری قبلی برداشته
-- می‌شوند. اعتبارسنجی هم‌خوانی ابعاد تصویر و http بودن لینک باقی می‌ماند.

ALTER TABLE ad_creatives
  ALTER COLUMN target_url DROP NOT NULL;

ALTER TABLE ad_creatives
  DROP CONSTRAINT IF EXISTS creative_banner_needs_image;

ALTER TABLE ad_creatives
  DROP CONSTRAINT IF EXISTS creative_card_needs_title;