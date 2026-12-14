-- جایگاه «بنر پایین فهرست» برای سه فهرست دیگر (`news-bottom`, `jobs-bottom`,
-- `classifieds-bottom`): کسب‌وکارها از قبل `businesses-bottom` را داشت و بقیهٔ
-- فهرست‌ها فقط بنر بالا/میان‌فهرست داشتند؛ یعنی مدیر تبلیغ نمی‌دانست کدام
-- فهرست جایگاه پایین دارد و کدام ندارد. سه جایگاه تازه رفتار صفحات را
-- قابل‌پیش‌بینی می‌کند.
--
-- کد و قالب‌ها باید با `PLACEMENT.*_BOTTOM` در
-- frontend/src/constants/adPlacements.ts و نگاشت adminpanel/src/constants/ads.ts
-- یکی باشند (scripts/check-placements.mjs).

INSERT INTO ad_placements (code, label_fa, max_items, allowed_types) VALUES
  ('news-bottom', 'بنر پایین فهرست اخبار', 1, ARRAY['banner']::creative_type[]),
  ('jobs-bottom', 'بنر پایین فهرست آگهی‌های کاری', 1, ARRAY['banner']::creative_type[]),
  ('classifieds-bottom', 'بنر پایین فهرست آگهی‌های متفرقه', 1, ARRAY['banner']::creative_type[])
ON CONFLICT (code) DO UPDATE
   SET label_fa = EXCLUDED.label_fa,
       max_items = EXCLUDED.max_items,
       allowed_types = EXCLUDED.allowed_types;
