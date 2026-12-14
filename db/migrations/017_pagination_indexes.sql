-- ایندکس‌های پشتیبان صفحه‌بندی: ترتیب فهرست‌ها دقیقاً همان ترتیب ORDER BY است
-- تا LIMIT/OFFSET بدون sort اضافه انجام شود. ستون id به‌عنوان tiebreaker است.

CREATE INDEX IF NOT EXISTS idx_news_published_id
  ON news_articles (published_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_jobs_published_id
  ON job_ads (published_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_classifieds_published_id
  ON classified_ads (published_at DESC, id DESC);

-- دایرکتوری کسب‌وکارها: تأییدشده‌ها اول، سپس تازه‌ترین ویرایش.
CREATE INDEX IF NOT EXISTS idx_companies_verified_updated_id
  ON companies (is_verified DESC, updated_at DESC, id DESC);
