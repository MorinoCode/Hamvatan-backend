-- =============================================================================
-- Tillsammans — قالب‌های مجاز هر جایگاه تبلیغ
-- نیازمند: schema.sql (ad_placements، creative_type) و seed.sql (ردیف جایگاه‌ها)
--
-- تا پیش از این، سازگاری قالب/جایگاه فقط در ثابت‌های سایت و پنل بود و سرور
-- هیچ بررسی‌ای نداشت؛ یعنی یک لینک متنی می‌توانست در جایگاه بنر ذخیره یا تأیید
-- شود و هرگز دیده نشود. این ستون همان قاعده را به دیتابیس می‌آورد و منبع
-- حقیقت بررسی‌های سرور (ثبت درخواست، تأیید، ساخت/ویرایش آگهی) است.
-- فایل idempotent است و روی دیتابیس موجود فقط ستون/مقادیر را کامل می‌کند.
-- =============================================================================

ALTER TABLE ad_placements
  ADD COLUMN IF NOT EXISTS allowed_types creative_type[];

-- مقدار هر جایگاه مطابق قرارداد فعلی سایت/پنل. جایگاه‌های ناشناخته مقدار پیش‌فرض
-- «همه قالب‌ها» را می‌گیرند تا افزودن ردیف تازه چیزی را نشکند.
UPDATE ad_placements
   SET allowed_types = ARRAY['banner']::creative_type[]
 WHERE code IN (
   'home-hero',
   'news-top', 'article-top',
   'jobs-top', 'job-top',
   'classifieds-top', 'classified-top',
   'businesses-top', 'business-top',
   'news-bottom', 'jobs-bottom', 'classifieds-bottom', 'businesses-bottom',
   'advertise-top', 'status-top', 'listing-status-top'
 );


-- پایان خبر تنها جایگاه بومی «کارت هم‌شکل محتوا» است: متن تمام شده و کارت
-- حامی ادامهٔ طبیعی خواندن است، نه بنر دومی در پایین صفحه (جایگاه‌های میان‌فهرست
-- بازنشسته‌اند؛ migration 044).
UPDATE ad_placements
   SET allowed_types = ARRAY['banner', 'sponsored_card', 'text_link']::creative_type[]
 WHERE code = 'article-bottom';

-- جایگاه‌های «میان فهرست» فقط کارت هم‌شکل محتوا می‌پذیرند: بنر در این نقطه
-- وسط کارت‌ها بی‌معناست و تکرار بنر پایین صفحه هم می‌شد (migration 045).
UPDATE ad_placements
   SET allowed_types = ARRAY['sponsored_card']::creative_type[]
 WHERE code IN ('news-infeed', 'classifieds-infeed');

UPDATE ad_placements
   SET allowed_types = ARRAY['banner', 'sponsored_card', 'text_link']::creative_type[]
 WHERE allowed_types IS NULL;

ALTER TABLE ad_placements
  ALTER COLUMN allowed_types SET DEFAULT ARRAY['banner', 'sponsored_card', 'text_link']::creative_type[];

ALTER TABLE ad_placements
  ALTER COLUMN allowed_types SET NOT NULL;

DO $$
BEGIN
  ALTER TABLE ad_placements
    ADD CONSTRAINT ad_placement_allowed_types_nonempty
    CHECK (cardinality(allowed_types) > 0);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

COMMENT ON COLUMN ad_placements.allowed_types IS
  'قالب‌هایی که AdSlot این جایگاه رندر می‌کند؛ سرور بر اساس همین ستون تأیید/ذخیره را رد می‌کند';
