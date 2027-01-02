-- 058: اصلاح تابع rollup_ad_stats برای ثبت کلیک‌های روزهایی که نمایش نداشته است
-- (استفاده از FULL OUTER JOIN به‌جای LEFT JOIN از روی ad_impressions)

CREATE OR REPLACE FUNCTION rollup_ad_stats(target_day date)
RETURNS void
LANGUAGE sql
AS $$
  INSERT INTO ad_stats_daily (day, creative_id, campaign_id, placement_id, impressions, clicks)
  SELECT target_day,
         coalesce(i.creative_id, c.creative_id) AS creative_id,
         coalesce(i.campaign_id, c.campaign_id) AS campaign_id,
         coalesce(i.placement_id, c.placement_id) AS placement_id,
         coalesce(i.impressions, 0)::integer AS impressions,
         coalesce(c.clicks, 0)::integer AS clicks
  FROM (
      SELECT creative_id, campaign_id, placement_id, count(*)::integer AS impressions
      FROM ad_impressions
      WHERE occurred_at >= target_day
        AND occurred_at < target_day + 1
      GROUP BY creative_id, campaign_id, placement_id
  ) i
  FULL OUTER JOIN (
      SELECT creative_id, campaign_id, placement_id, count(*)::integer AS clicks
      FROM ad_clicks
      WHERE occurred_at >= target_day
        AND occurred_at < target_day + 1
      GROUP BY creative_id, campaign_id, placement_id
  ) c
    ON c.creative_id = i.creative_id
   AND c.placement_id = i.placement_id
  ON CONFLICT (day, creative_id, placement_id) DO UPDATE
    SET campaign_id = EXCLUDED.campaign_id,
        impressions = EXCLUDED.impressions,
        clicks = EXCLUDED.clicks;
$$;
