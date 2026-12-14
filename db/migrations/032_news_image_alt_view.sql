-- ستون تازهٔ `image_alt` را به ویو عمومی `published_news` هم می‌رساند.
--
-- چرا لازم است: ویو با `SELECT a.*` ساخته شده، ولی پستگرس فهرست ستون‌های ویو را
-- در همان CREATE ثبت می‌کند؛ ستونی که بعداً به جدول اضافه شود در ویو دیده
-- نمی‌شود و `SELECT v.image_alt` روی `published_news` خطا می‌دهد (نتیجهٔ آن در
-- API، خطای ۵۰۰ روی فهرست و جزئیات خبر بود). `CREATE OR REPLACE VIEW` هم با
-- ستون تازه در میانهٔ فهرست مجاز نیست، پس ویو صریحاً از نو ساخته می‌شود.
--
-- همان تعریف `db/schema.sql` است؛ اگر آن‌جا عوض شود، این‌جا هم باید عوض شود.
DROP VIEW IF EXISTS published_news;

CREATE VIEW published_news AS
SELECT a.*, c.slug AS category_slug, c.name_fa AS category_name
FROM news_articles a
JOIN news_categories c ON c.id = a.category_id
WHERE a.status = 'published' AND a.published_at <= now();
