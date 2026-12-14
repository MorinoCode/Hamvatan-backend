-- تیتر/چکیدهٔ اختیاری سوئدی برای اخبار (سئوی محلی سوئد).
--
-- چرا اختیاری: سایت فارسی می‌ماند و فقط بعضی خبرها نسخهٔ سوئدی می‌گیرند؛
-- فیلد اجباری یعنی هر خبر تازه بدون ترجمه شکسته می‌شود. هر دو ستون nullable
-- و بدون default هستند، پس همهٔ ردیف‌های موجود دست‌نخورده می‌مانند و هیچ
-- کوئری/فرم فعلی به آن‌ها وابسته نیست.

ALTER TABLE news_articles
  ADD COLUMN IF NOT EXISTS title_sv   text,
  ADD COLUMN IF NOT EXISTS excerpt_sv text;

-- ویو عمومی با `SELECT a.*` ساخته شده بود و ستون تازه در آن دیده نمی‌شود مگر
-- ویو بازسازی شود. نام/نوع ستون‌های قبلی عوض نمی‌شود؛ فقط دو ستون تازه در
-- انتهای بخش `a.*` اضافه می‌شوند. drop و create در یک تراکنش اجرا می‌شوند.
DROP VIEW IF EXISTS published_news;
CREATE VIEW published_news AS
SELECT a.*, c.slug AS category_slug, c.name_fa AS category_name
FROM news_articles a
JOIN news_categories c ON c.id = a.category_id
WHERE a.status = 'published' AND a.published_at <= now();

-- نقشهٔ سایت فقط خبرهای دارای متن سوئدی را دو نسخه می‌کند؛ این ایندکس همان
-- فیلتر را پوشش می‌دهد و بقیهٔ خبر‌ها باری اضافه نمی‌گیرند.
CREATE INDEX IF NOT EXISTS idx_news_articles_swedish
  ON news_articles (published_at DESC, id DESC)
  WHERE title_sv IS NOT NULL AND btrim(title_sv) <> '';
