-- =============================================================================
-- ۰۶۷) قیمت‌گذاری پویا برای جایگاه‌های تبلیغاتی (هفتگی و ماهانه قابل مدیریت در پنل ادمین)
--
-- ستون `base_price` از مایگریشن ۰۲۳ وجود دارد (به‌عنوان قیمت هفتگی به کرون سوئد).
-- ستون `monthly_price` برای قیمت ماهانه اضافه می‌شود و ردیف‌های فعلی که هنوز
-- قیمتی ندارند با مقادیر اولیه پر می‌شوند تا هیچ قیمتی در کد هاردکد نماند.
-- =============================================================================

ALTER TABLE ad_placements
  ADD COLUMN IF NOT EXISTS monthly_price numeric(12, 2);

ALTER TABLE ad_placements
  DROP CONSTRAINT IF EXISTS ad_placement_monthly_price_nonneg;
ALTER TABLE ad_placements
  ADD CONSTRAINT ad_placement_monthly_price_nonneg
  CHECK (monthly_price IS NULL OR monthly_price >= 0);

COMMENT ON COLUMN ad_placements.base_price IS 'قیمت هفتگی جایگاه تبلیغ (کرون سوئد) — قابل ویرایش در پنل ادمین';
COMMENT ON COLUMN ad_placements.monthly_price IS 'قیمت ماهانه جایگاه تبلیغ (کرون سوئد) — قابل ویرایش در پنل ادمین';

UPDATE ad_placements
   SET base_price = CASE
         WHEN code = 'home-hero' THEN 1490
         WHEN code LIKE '%-top' OR code LIKE '%-infeed' THEN 890
         ELSE 490
       END
 WHERE base_price IS NULL;

UPDATE ad_placements
   SET monthly_price = ROUND(base_price * 3.5)
 WHERE monthly_price IS NULL
   AND base_price IS NOT NULL;
