-- =============================================================================
-- آمار جست‌وجوهای عمومی: «چند بار این عبارت جست‌وجو شد و چند بار صفر نتیجه داد»
-- =============================================================================
-- انگیزه: تنها راه فهمیدن اینکه کدام دسته/مترادف در محتوا کم است، دیدن
-- جست‌وجوهایی است که بینتیجه مانده‌اند. چهار فهرست عمومی (اخبار، آگهی کاری،
-- آگهی متفرقه، کسب‌وکار) عبارت را از یک تابع مشترک ثبت می‌کنند.
--
-- چرا تجمیع روزانه و نه یک ردیف به‌ازای هر جست‌وجو:
--   ۱) حجم نوشتن متناسب با «عبارت‌های یکتا در روز» است، نه ترافیک؛
--   ۲) یک ردیف به‌ازای هر بازدید یعنی جدول بزرگ + ایندکس گران + کار پاکسازی.
-- `term` نرمال‌شده و کوتاه‌شده ذخیره می‌شود (lib/searchStats.js) و هیچ IP،
-- شناسهٔ کاربر یا user-agent نگه داشته نمی‌شود؛ فقط متن جست‌وجو، دامنه و دسته.
--
-- `category` به‌جای NULL مقدار '' می‌گیرد تا کلید اصلی ساده بماند (NULL در
-- PRIMARY KEY باعث می‌شود ON CONFLICT هر بار ردیف تازه بسازد).
CREATE TABLE IF NOT EXISTS search_stats_daily (
  day          date        NOT NULL DEFAULT (now() AT TIME ZONE 'UTC')::date,
  scope        text        NOT NULL,
  category     text        NOT NULL DEFAULT '',
  term         text        NOT NULL,
  searches     integer     NOT NULL DEFAULT 0,
  zero_results integer     NOT NULL DEFAULT 0,
  last_seen_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT search_stats_scope_valid
    CHECK (scope IN ('news', 'jobs', 'classifieds', 'businesses')),
  CONSTRAINT search_stats_term_length
    CHECK (char_length(term) BETWEEN 2 AND 64),
  CONSTRAINT search_stats_counts_valid
    CHECK (searches >= 0 AND zero_results >= 0 AND zero_results <= searches),

  PRIMARY KEY (day, scope, category, term)
);

-- صفحهٔ «کیفیت جست‌وجو» در پنل، پرمصرف‌ترین بینتیجه‌ها را در بازهٔ اخیر می‌خواند.
CREATE INDEX IF NOT EXISTS idx_search_stats_zero
  ON search_stats_daily (day DESC, zero_results DESC);
