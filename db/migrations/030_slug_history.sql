-- تاریخچهٔ اسلاگ (نشانی) خبر و کسب‌وکار برای ریدایرکت ۳۰۱.
--
-- slug در پنل قابل ویرایش است. پیش از این، تغییر slug یعنی ۴۰۴ برای همهٔ
-- لینک‌های قبلی: بک‌لینک‌های بیرونی، خبرنامه، اشتراک‌گذاری‌های قدیمی و
-- نتیجه‌های جست‌وجوی گوگل که نشانی قدیمی را ایندکس کرده‌اند. آن اعتبار
-- برای همیشه از دست می‌رفت.
--
-- قاعده: هر بار slug عوض می‌شود، نشانی **قبلی** با شناسهٔ همان ردیف این‌جا
-- ثبت می‌شود. مسیر جزئیات اگر slug را در ویو عمومی پیدا نکند، این جدول را
-- می‌خواند و به نشانی فعلی همان ردیف ۳۰۱ می‌دهد. چون هر ردیف تاریخچه به خود
-- محتوا وصل است (نه به یک رشته)، زنجیرهٔ ریدایرکت ساخته نمی‌شود: نشانی‌های
-- قدیمی همه یک‌پله به slug فعلی می‌رسند.
--
-- slug کلید اصلی است: یک نشانی در هر لحظه فقط به یک محتوا اشاره می‌کند. اگر
-- محتوایی به نشانی قبلی خودش برگردد، ردیف تاریخچه‌اش پاک می‌شود تا ۳۰۱ به
-- خودش (حلقه) پیش نیاید؛ این کار در `src/lib/slugHistory.js` انجام می‌شود.
--
-- حذف محتوا تاریخچه را هم می‌برد (ON DELETE CASCADE): نشانی قدیمی محتوای
-- حذف‌شده نباید به صفحهٔ ناموجود ۳۰۱ بدهد.

CREATE TABLE IF NOT EXISTS news_slug_history (
  slug       text PRIMARY KEY,
  news_id    bigint NOT NULL REFERENCES news_articles (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_news_slug_history_news
  ON news_slug_history (news_id);

CREATE TABLE IF NOT EXISTS company_slug_history (
  slug       text PRIMARY KEY,
  company_id bigint NOT NULL REFERENCES companies (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_company_slug_history_company
  ON company_slug_history (company_id);
