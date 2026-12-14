-- جایگاه «بنر بالای صفحهٔ اصلی» (home-top) حذف شد: صفحهٔ اصلی از همان ابتدا با
-- بیلبورد home-hero شروع می‌شود و یک بنر جداگانه پیش از آن فقط بازدیدکننده را از
-- محتوا دور می‌کرد.
--
-- دادهٔ موجود قربانی حذف جایگاه نمی‌شود:
--   • آگهی‌هایی که در home-top اجرا می‌شدند به home-hero (همان ابتدای صفحهٔ اصلی،
--     قالب بنر) منتقل می‌شوند تا کمپین بی‌صدا از سایت بیرون نیفتد.
--   • درخواست‌های آگهیِ ثبت‌شده روی این جایگاه آزاد می‌شوند (مثل 020)؛ جایگاه
--     هنگام تأیید در پنل انتخاب می‌شود و FK اجازهٔ حذف ردیف را نمی‌داد.
--   • اتصال‌های باقی‌ماندهٔ creative→placement با ON DELETE CASCADE پاک می‌شوند.
--
-- تاریخچه: 020 این ردیف را می‌سازد. آن migration اجراشده و تغییرناپذیر است؛ این
-- فایل تازه همان ردیف را برمی‌دارد تا دیتابیس موجود و دیتابیس تازه به یک وضعیت
-- برسند. اسکریپت هم idempotent است: اگر ردیف نباشد هیچ‌کاری نمی‌کند.

INSERT INTO ad_creative_placements (creative_id, placement_id, weight)
SELECT cp.creative_id, hero.id, cp.weight
  FROM ad_creative_placements cp
  JOIN ad_placements old_placement
    ON old_placement.id = cp.placement_id AND old_placement.code = 'home-top'
  JOIN ad_placements hero ON hero.code = 'home-hero'
ON CONFLICT (creative_id, placement_id) DO NOTHING;

UPDATE ad_requests SET placement_code = NULL WHERE placement_code = 'home-top';

DELETE FROM ad_placements WHERE code = 'home-top';
