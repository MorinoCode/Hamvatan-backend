-- ستون‌های جدید ad_creatives ترتیب ستون‌های view قدیمی را عوض کرده‌اند؛
-- CREATE OR REPLACE در این حالت مجاز نیست، پس view بی‌وابستگی دوباره ساخته می‌شود.
DROP VIEW IF EXISTS active_ad_creatives;

CREATE VIEW active_ad_creatives AS
SELECT cr.*, cp.advertiser_id, cp.status AS campaign_status,
       cp.starts_at, cp.ends_at
FROM ad_creatives cr
JOIN ad_campaigns cp ON cp.id = cr.campaign_id
WHERE cr.is_active
  AND cr.deleted_at IS NULL
  AND cp.status = 'active'
  AND cp.starts_at <= now()
  AND cp.ends_at > now();
