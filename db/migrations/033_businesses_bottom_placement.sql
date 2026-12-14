-- جایگاه «بنر پایین فهرست کسب‌وکارها» (`businesses-bottom`): صفحهٔ کسب‌وکارها
-- بعد از صفحه‌بندی، در پایین صفحه، بنر اختصاصی خودش را دارد؛ پیش‌تر فقط
-- `businesses-top` بود و همین یک بنر در بالای فهرست تکرار می‌شد.
--
-- کد و قالب‌ها باید با `PLACEMENT.BUSINESSES_BOTTOM` در
-- frontend/src/constants/adPlacements.ts و نگاشت adminpanel/src/constants/ads.ts
-- یکی باشند (scripts/check-placements.mjs).

INSERT INTO ad_placements (code, label_fa, max_items, allowed_types) VALUES
  ('businesses-bottom', 'بنر پایین فهرست کسب‌وکارها', 1, ARRAY['banner']::creative_type[])
ON CONFLICT (code) DO UPDATE
   SET label_fa = EXCLUDED.label_fa,
       max_items = EXCLUDED.max_items,
       allowed_types = EXCLUDED.allowed_types;
