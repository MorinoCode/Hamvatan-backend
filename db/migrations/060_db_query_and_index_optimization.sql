-- =============================================================================
-- ۰۶۰) بهینه‌سازی ایندکس‌های دیتابیس (حذف تکراری‌ها، ایندکس FKها و Keyset/Covering)
-- -----------------------------------------------------------------------------
-- ۱) حذف ۴ ایندکس تکراری/اضافی که صرفاً هزینهٔ نوشتن (INSERT/UPDATE) و حافظه داشتند.
-- ۲) افزودن ایندکس برای کلیدهای خارجی پرکاربرد (جلوگیری از Seq Scan در DELETE/JOIN).
-- ۳) هم‌راستاسازی ایندکس‌های صفحه‌بندی Keyset با tiebreaker `id DESC`، افزودن
--    ایندکس ترکیبی شهر×دسته، ایندکس انقضای آگهی، Covering Index تصاویر متفرقه
--    و ایندکس دقیق ترتیب دایرکتوری کسب‌وکارها (بدون Sort اضافه).
-- =============================================================================

-- --- ۱) حذف ایندکس‌های دقیقاً تکراری یا پوشش‌داده‌شده توسط PK -----------------
DROP INDEX IF EXISTS idx_classified_ads_pending_review;
DROP INDEX IF EXISTS idx_job_ads_pending_review;
DROP INDEX IF EXISTS idx_content_reports_target;
DROP INDEX IF EXISTS idx_ad_stats_day;

-- --- ۲) ایندکس کلیدهای خارجی پرکاربرد بدون ایندکس پیشرو ---------------------
CREATE INDEX IF NOT EXISTS idx_two_factor_challenges_user
  ON two_factor_challenges (user_id);

CREATE INDEX IF NOT EXISTS idx_push_delivery_receipts_subscription
  ON push_delivery_receipts (subscription_id);

CREATE INDEX IF NOT EXISTS idx_notification_outbox_request
  ON notification_outbox (request_id)
  WHERE request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ad_waitlist_placement_waiting
  ON ad_placement_waitlist (placement_id, requested_at)
  WHERE status = 'waiting';

CREATE INDEX IF NOT EXISTS idx_ad_report_links_campaign
  ON ad_report_links (campaign_id);

CREATE INDEX IF NOT EXISTS idx_ad_requests_campaign
  ON ad_requests (campaign_id)
  WHERE campaign_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ad_requests_creative
  ON ad_requests (creative_id)
  WHERE creative_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_news_articles_source
  ON news_articles (source_id)
  WHERE source_id IS NOT NULL;

-- --- ۳) ایندکس‌های Keyset با tiebreaker `id DESC` و مسیرهای داغ --------------
-- اخبار منتشرشده
CREATE INDEX IF NOT EXISTS idx_news_published_keyset
  ON news_articles (published_at DESC, id DESC)
  WHERE status = 'published';

CREATE INDEX IF NOT EXISTS idx_news_category_published_keyset
  ON news_articles (category_id, published_at DESC, id DESC)
  WHERE status = 'published';

DROP INDEX IF EXISTS idx_news_published;
DROP INDEX IF EXISTS idx_news_category_published;

-- آگهی‌های کاری فعال + لندینگ شهر×دسته + کرون انقضا
CREATE INDEX IF NOT EXISTS idx_jobs_active_keyset
  ON job_ads (published_at DESC, id DESC)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_jobs_category_active_keyset
  ON job_ads (category_id, published_at DESC, id DESC)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_jobs_location_category_active
  ON job_ads (location_id, category_id, published_at DESC, id DESC)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_jobs_active_expires
  ON job_ads (expires_at)
  WHERE status = 'active' AND expires_at IS NOT NULL;

DROP INDEX IF EXISTS idx_jobs_active;
DROP INDEX IF EXISTS idx_jobs_category_active;

-- آگهی‌های متفرقه فعال + شهر×دسته + کرون انقضا + Covering Index تصویر اول
CREATE INDEX IF NOT EXISTS idx_classifieds_active_keyset
  ON classified_ads (published_at DESC, id DESC)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_classifieds_category_active_keyset
  ON classified_ads (category_id, published_at DESC, id DESC)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_classifieds_location_category_active
  ON classified_ads (location_id, category_id, published_at DESC, id DESC)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_classifieds_active_expires
  ON classified_ads (expires_at)
  WHERE status = 'active' AND expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_classified_images_cover
  ON classified_ad_images (ad_id, sort_order, id)
  INCLUDE (url, width, height);

DROP INDEX IF EXISTS idx_classifieds_active;
DROP INDEX IF EXISTS idx_classifieds_category_active;

-- دایرکتوری کسب‌وکارها: دقیقاً منطبق با ORDER BY در businesses.js (بدون Sort)
CREATE INDEX IF NOT EXISTS idx_companies_published_keyset
  ON companies (
    (CASE WHEN is_verified THEN 1 ELSE 0 END) DESC,
    coalesce(published_at, '-infinity'::timestamptz) DESC,
    id DESC
  )
  WHERE is_published;

CREATE INDEX IF NOT EXISTS idx_companies_cat_loc_published_keyset
  ON companies (
    category_id,
    location_id,
    (CASE WHEN is_verified THEN 1 ELSE 0 END) DESC,
    coalesce(published_at, '-infinity'::timestamptz) DESC,
    id DESC
  )
  WHERE is_published;

-- پنل مدیریت: صف پوش، audit log، درخواست‌های تبلیغ و outbox
CREATE INDEX IF NOT EXISTS idx_push_events_recent
  ON push_events (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_admin_audit_created_id
  ON admin_audit_log (created_at DESC, id DESC);

DROP INDEX IF EXISTS idx_admin_audit_created;

CREATE INDEX IF NOT EXISTS idx_ad_requests_status_created_id
  ON ad_requests (status, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_notification_outbox_status_recent
  ON notification_outbox (status, created_at DESC, id DESC);

DROP INDEX IF EXISTS idx_notification_outbox_status;
