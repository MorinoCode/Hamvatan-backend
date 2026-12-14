-- جایگاه مشترک `global-top` («بنر بالای همهٔ صفحات») حذف شد: یک تبلیغ در هدر
-- همهٔ صفحات تکرار می‌شد و هیچ صفحه نمی‌توانست بنر بالای خودش را داشته باشد.
-- جای آن، هر صفحهٔ محتوایی جایگاه «بالای صفحه» اختصاصی خودش را دارد.
--
-- کدها باید با `PLACEMENT` در frontend/src/constants/adPlacements.ts و نگاشت
-- adminpanel/src/constants/ads.ts یکی باشند (scripts/check-placements.mjs).

ALTER TABLE ad_placements
  ADD COLUMN IF NOT EXISTS allowed_types creative_type[];

INSERT INTO ad_placements (code, label_fa, max_items, allowed_types) VALUES
  ('home-top',        'بنر بالای صفحه اصلی',             1, ARRAY['banner']::creative_type[]),
  ('news-top',        'بنر بالای فهرست اخبار',            1, ARRAY['banner']::creative_type[]),
  ('article-top',     'بنر بالای صفحه خبر',              1, ARRAY['banner']::creative_type[]),
  ('jobs-top',        'بنر بالای فهرست آگهی‌های کاری',    1, ARRAY['banner']::creative_type[]),
  ('job-top',         'بنر بالای صفحه آگهی کاری',        1, ARRAY['banner']::creative_type[]),
  ('classifieds-top', 'بنر بالای فهرست آگهی‌های متفرقه',  1, ARRAY['banner']::creative_type[]),
  ('classified-top',  'بنر بالای صفحه آگهی متفرقه',      1, ARRAY['banner']::creative_type[]),
  ('businesses-top',  'بنر بالای فهرست کسب‌وکارها',       1, ARRAY['banner']::creative_type[]),
  ('business-top',    'بنر بالای پروفایل کسب‌وکار',       1, ARRAY['banner']::creative_type[])
ON CONFLICT (code) DO UPDATE
   SET label_fa = EXCLUDED.label_fa,
       max_items = EXCLUDED.max_items,
       allowed_types = EXCLUDED.allowed_types;

-- آگهی‌هایی که در جایگاه «همهٔ صفحات» اجرا می‌شدند حذف نمی‌شوند؛ به همهٔ جایگاه‌های
-- «بالای صفحه» منتقل می‌شوند تا همان پوشش قبلی را حفظ کنند و کمپین بی‌صدا از سایت
-- بیرون نیفتد.
INSERT INTO ad_creative_placements (creative_id, placement_id, weight)
SELECT cp.creative_id, p.id, cp.weight
  FROM ad_creative_placements cp
  JOIN ad_placements old_placement
    ON old_placement.id = cp.placement_id AND old_placement.code = 'global-top'
  JOIN ad_placements p
    ON p.code IN (
      'home-top', 'news-top', 'article-top', 'jobs-top', 'job-top',
      'classifieds-top', 'classified-top', 'businesses-top', 'business-top'
    )
ON CONFLICT (creative_id, placement_id) DO NOTHING;

-- درخواستی که جایگاه قدیمی را انتخاب کرده بود آزاد می‌شود (خارج از حالت pending
-- جایگاه هنگام تأیید در پنل تعیین می‌شود) تا حذف ردیف جایگاه با FK مسدود نشود.
UPDATE ad_requests SET placement_code = NULL WHERE placement_code = 'global-top';

DELETE FROM ad_placements WHERE code = 'global-top';
