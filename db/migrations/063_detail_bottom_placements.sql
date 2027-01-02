-- =============================================================================
-- ۰۶۳ — افزودن جایگاه پایین صفحه جزئیات آگهی کاری و آگهی متفرقه
--
-- هم‌تراز با «پایان خبر» (article-bottom): صفحات جزئیات آگهی کاری و آگهی
-- متفرقه هم در پایین صفحه جایگاه تبلیغ اختصاصی خودشان را دارند و هر سه قالب
-- تبلیغ را می‌پذیرند.
-- =============================================================================

INSERT INTO ad_placements (code, label_fa, max_items, is_active, allowed_types)
VALUES
  (
    'job-bottom',
    'بنر پایین صفحه آگهی کاری',
    1,
    true,
    ARRAY['banner', 'sponsored_card', 'text_link']::creative_type[]
  ),
  (
    'classified-bottom',
    'بنر پایین صفحه آگهی متفرقه',
    1,
    true,
    ARRAY['banner', 'sponsored_card', 'text_link']::creative_type[]
  )
ON CONFLICT (code) DO UPDATE
  SET label_fa = EXCLUDED.label_fa,
      max_items = EXCLUDED.max_items,
      is_active = true,
      allowed_types = EXCLUDED.allowed_types;

INSERT INTO ad_placement_image_rules (placement_id, type, aspect_ratio, min_width, min_height)
SELECT p.id, 'banner'::creative_type, 3.0000, 600, 200
  FROM ad_placements p
 WHERE p.code IN ('job-bottom', 'classified-bottom')
ON CONFLICT (placement_id, type) DO NOTHING;

INSERT INTO ad_placement_image_rules (placement_id, type, aspect_ratio, min_width, min_height)
SELECT p.id, 'sponsored_card'::creative_type, 1.7778, 480, 270
  FROM ad_placements p
 WHERE p.code IN ('job-bottom', 'classified-bottom')
ON CONFLICT (placement_id, type) DO NOTHING;
