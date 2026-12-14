-- بدنهٔ کامل سوئدی خبر.
--
-- تصمیم محصولی: نسخهٔ `/news/<slug>/sv` فقط وقتی وجود دارد و ایندکس می‌شود که
-- متن سوئدی کامل داشته باشد. قبلاً /sv تیتر و لید سوئدی داشت ولی بدنهٔ فارسی؛
-- خوانندهٔ سوئدی وسط صفحه به متن فارسی می‌رسید (صفحهٔ بی‌کیفیت برای گوگل و
-- آزاردهنده برای کاربر). حالا «ترجمهٔ کامل» = تیتر + خلاصه + متن سوئدی.
--
-- ستون nullable و بدون default است: همهٔ ردیف‌های موجود دست‌نخورده می‌مانند و
-- خبر بدون ترجمه دقیقاً مثل قبل فقط فارسی است. خالی/فاصله هم مثل نبودن است
-- (همان قاعده‌ای که برای title_sv/excerpt_sv استفاده می‌شود).

ALTER TABLE news_articles
  ADD COLUMN IF NOT EXISTS body_sv text;

-- ویو عمومی با `SELECT a.*` ساخته شده بود و ستون تازه در آن دیده نمی‌شود مگر
-- ویو بازسازی شود. هیچ ستونی عوض نمی‌شود؛ فقط body_sv در `a.*` اضافه می‌شود.
DROP VIEW IF EXISTS published_news;
CREATE VIEW published_news AS
SELECT a.*, c.slug AS category_slug, c.name_fa AS category_name
FROM news_articles a
JOIN news_categories c ON c.id = a.category_id
WHERE a.status = 'published' AND a.published_at <= now();

-- ایندکس سئوی سوئدی حالا سه شرط را می‌پوشاند (تیتر + خلاصه + بدنه)، چون فقط
-- خبر کاملاً ترجمه‌شده دو نشانی در نقشهٔ سایت دارد.
DROP INDEX IF EXISTS idx_news_articles_swedish;
CREATE INDEX IF NOT EXISTS idx_news_articles_swedish
  ON news_articles (published_at DESC, id DESC)
  WHERE title_sv IS NOT NULL AND btrim(title_sv) <> ''
    AND excerpt_sv IS NOT NULL AND btrim(excerpt_sv) <> ''
    AND body_sv IS NOT NULL AND btrim(body_sv) <> '';

-- دادهٔ نمونه: همان خبری که تیتر/خلاصهٔ سوئدی داشت متن سوئدی هم می‌گیرد تا
-- نسخهٔ /sv نمونه واقعاً یک صفحهٔ کامل باشد. فقط ردیف دمو، فقط وقتی خالی است
-- (اجرای دوبارهٔ مهاجرت چیزی را بازنویسی نمی‌کند).
UPDATE news_articles
   SET body_sv = E'Migrationsverket uppger att den genomsnittliga handläggningstiden för arbetstillstånd har kortats under de senaste månaderna. Förändringen förklaras främst med det digitaliserade systemet och att fler handläggare granskar ärenden.\n\nEnligt rapporten går ärenden där arbetsgivaren och arbetstagaren skickat in alla handlingar komplett och samtidigt snabbare. Ofullständiga handlingar är fortfarande en av de vanligaste orsakerna till att handläggningen drar ut på tiden.\n\nSakkunniga rekommenderar att organisationnummer, anställningsavtal och försäkringsuppgifter kontrolleras innan ansökan skickas in, så att ärendet inte hamnar i steget »begäran om komplettering«.'
 WHERE slug = 'demo-work-permit-processing'
   AND (body_sv IS NULL OR btrim(body_sv) = '');
