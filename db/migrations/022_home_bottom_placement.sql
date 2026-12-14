-- جایگاه «بنر پایین صفحه اصلی» (`home-bottom`): صفحهٔ اصلی علاوه بر بنر بالای صفحه،
-- در پایین صفحه هم یک بنر اختصاصی خودش را دارد. پیش‌تر فقط `article-bottom`
-- (پایان خبر) جایگاه پایین صفحه بود.
--
-- کد و قالب‌ها باید با `PLACEMENT.HOME_BOTTOM` در
-- frontend/src/constants/adPlacements.ts و نگاشت adminpanel/src/constants/ads.ts
-- یکی باشند (scripts/check-placements.mjs).

INSERT INTO ad_placements (code, label_fa, max_items, allowed_types) VALUES
  ('home-bottom', 'بنر پایین صفحه اصلی', 1, ARRAY['banner']::creative_type[])
ON CONFLICT (code) DO UPDATE
   SET label_fa = EXCLUDED.label_fa,
       max_items = EXCLUDED.max_items,
       allowed_types = EXCLUDED.allowed_types;
