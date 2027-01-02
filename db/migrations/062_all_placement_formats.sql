-- =============================================================================
-- ۰۶۲ — آزاد کردن هر سه قالب تبلیغ (بنر، کارت تبلیغاتی، لینک متنی) در همه جایگاه‌ها
--
-- ادمین باید بتواند برای هر جایگاه سایت آزادانه انتخاب کند تبلیغش به شکل
-- بنر تصویری، کارت تبلیغاتی یا لینک متنی نمایش داده شود.
-- قواعد تصویر (بنر ۳:۱ و کارت ۱۶:۹) برای همه جایگاه‌ها کامل می‌شود تا هیچ
-- جایگاه تصویرپذیری بدون قاعده نماند.
-- =============================================================================

UPDATE ad_placements
   SET allowed_types = ARRAY['banner', 'sponsored_card', 'text_link']::creative_type[];

INSERT INTO ad_placement_image_rules (placement_id, type, aspect_ratio, min_width, min_height)
SELECT p.id, 'banner'::creative_type, 3.0000, 600, 200
  FROM ad_placements p
ON CONFLICT (placement_id, type) DO NOTHING;

INSERT INTO ad_placement_image_rules (placement_id, type, aspect_ratio, min_width, min_height)
SELECT p.id, 'sponsored_card'::creative_type, 1.7778, 480, 270
  FROM ad_placements p
ON CONFLICT (placement_id, type) DO NOTHING;
