-- آخرین صفحات محتوایی که جایگاه «بنر بالای صفحه» نداشتند: صفحهٔ درخواست تبلیغات
-- (`/advertise`) و دو مسیر وضعیت (`/advertise/status/:token` و
-- `/post-ad/status/:kind/:token`). هر صفحه جایگاه اختصاصی خودش را دارد؛ هیچ
-- جایگاه مشترک/سراسری‌ای ساخته نمی‌شود.
--
-- کدها باید با `PLACEMENT` در frontend/src/constants/adPlacements.ts و نگاشت
-- adminpanel/src/constants/ads.ts یکی باشند (scripts/check-placements.mjs).

ALTER TABLE ad_placements
  ADD COLUMN IF NOT EXISTS allowed_types creative_type[];

INSERT INTO ad_placements (code, label_fa, max_items, allowed_types) VALUES
  ('advertise-top',      'بنر بالای صفحه درخواست تبلیغات',     1, ARRAY['banner']::creative_type[]),
  ('status-top',         'بنر بالای صفحه وضعیت درخواست تبلیغ', 1, ARRAY['banner']::creative_type[]),
  ('listing-status-top', 'بنر بالای صفحه وضعیت آگهی',          1, ARRAY['banner']::creative_type[])
ON CONFLICT (code) DO UPDATE
   SET label_fa = EXCLUDED.label_fa,
       max_items = EXCLUDED.max_items,
       allowed_types = EXCLUDED.allowed_types;
