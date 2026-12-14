-- جست‌وجوی دایرکتوری کسب‌وکارها (?q=) روی نام، تگ‌لاین و متن معرفی.
-- عبارت دقیقاً همان expression ای است که در WHERE مسیر /businesses می‌آید؛
-- وگرنه planner این ایندکس را نمی‌بیند.
CREATE INDEX IF NOT EXISTS idx_companies_search_trgm
  ON companies USING gin (
    (coalesce(name, '') || ' ' || coalesce(tagline, '') || ' ' || coalesce(description, ''))
    gin_trgm_ops
  );
