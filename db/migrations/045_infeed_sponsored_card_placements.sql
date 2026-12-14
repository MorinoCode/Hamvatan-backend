-- جایگاه «میان فهرست» به شکل درست برمی‌گردد: داخل شبکهٔ کارت‌ها (بعد از کارت
-- پنجم) و فقط برای «کارت هم‌شکل محتوا»، نه بنر. خطای نسخهٔ قبل این بود که
-- جایگاه میان‌فهرست بعد از صفحه‌بندی و زیر بنر پایین رندر می‌شد و دو کادر
-- تبلیغ پشت سر هم می‌ساخت (039–043). این دو ردیف همان باگ را برنمی‌گردانند،
-- چون فقط کارت می‌پذیرند و اسلاتشان داخل خودِ فهرست است.
INSERT INTO ad_placements (code, label_fa, max_items, is_active, allowed_types)
VALUES
  ('news-infeed', 'کارت میان فهرست اخبار', 1, true, ARRAY['sponsored_card']::creative_type[]),
  ('classifieds-infeed', 'کارت میان فهرست آگهی‌های متفرقه', 1, true, ARRAY['sponsored_card']::creative_type[])
ON CONFLICT (code) DO UPDATE
  SET label_fa = EXCLUDED.label_fa,
      max_items = EXCLUDED.max_items,
      is_active = true,
      allowed_types = EXCLUDED.allowed_types;
