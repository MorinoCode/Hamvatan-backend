-- مدیریت آگهی توسط مهمان با همان توکن پیگیری: تمدید، ویرایش و بستن.
--
-- closed_at: آگهی‌ای که خود آگهی‌دهنده بسته است، از «منقضی‌شده» جدا می‌شود تا
--            تمدید دوباره آن را زنده نکند.
-- renewed_at: برای throttle تمدید (حداکثر یک بار در ۲۴ ساعت) و نمایش «آخرین تمدید».
ALTER TABLE job_ads
  ADD COLUMN IF NOT EXISTS closed_at timestamptz,
  ADD COLUMN IF NOT EXISTS renewed_at timestamptz;

ALTER TABLE classified_ads
  ADD COLUMN IF NOT EXISTS closed_at timestamptz,
  ADD COLUMN IF NOT EXISTS renewed_at timestamptz;
