-- =============================================================================
-- Tillsammans — صف بازبینی درخواست‌های تبلیغات
-- نیازمند: schema.sql (ad_placements، creative_type، set_updated_at) و auth.sql (users)
--
-- قاعده محصول: هر آگهی که از سایت ثبت می‌شود ابتدا اینجا با وضعیت pending
-- می‌ماند و هیچ‌جای سایت نمایش داده نمی‌شود. تأیید مدیر یک کمپین/کریتیو واقعی
-- می‌سازد (creative_id/campaign_id همین‌جا ثبت می‌شود) و رد شدن فقط وضعیت را
-- عوض می‌کند؛ بنابراین هیچ مسیری از سایت مستقیم به جدول‌های نمایش نمی‌نویسد.
-- =============================================================================

DO $$
BEGIN
  CREATE TYPE ad_request_status AS ENUM ('pending', 'approved', 'rejected');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS ad_requests (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  status          ad_request_status NOT NULL DEFAULT 'pending',

  -- اطلاعات تماس درخواست‌دهنده (ممکن است هنوز آگهی‌دهنده ثبت‌شده نباشد)
  advertiser_name text NOT NULL,
  contact_name    text NOT NULL,
  -- فرم عمومی فقط تماس می‌خواهد؛ حداقل یکی از ایمیل یا تلفن باید پر باشد.
  contact_email   text,
  contact_phone   text,
  message         text,

  -- محتوای آگهی؛ بعد از تماس در پنل کامل می‌شود، پس اجباری نیست.
  placement_code  text REFERENCES ad_placements (code) ON UPDATE CASCADE,
  type            creative_type,
  title           text,
  description     text,
  sponsor         text,
  image_url       text,
  image_width     smallint,
  image_height    smallint,
  target_url      text,
  cta_label       text,

  -- نتیجه بازبینی
  review_note     text,
  reviewed_at     timestamptz,
  reviewed_by     bigint REFERENCES users (id) ON DELETE SET NULL,
  -- پس از تأیید، به ردیف‌های واقعی نمایش وصل می‌شود
  campaign_id     bigint REFERENCES ad_campaigns (id) ON DELETE SET NULL,
  creative_id     bigint REFERENCES ad_creatives (id) ON DELETE SET NULL,

  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT ad_request_advertiser_name_length CHECK (char_length(advertiser_name) BETWEEN 2 AND 120),
  CONSTRAINT ad_request_contact_name_length    CHECK (char_length(contact_name) BETWEEN 2 AND 120),
  CONSTRAINT ad_request_email_format
    CHECK (contact_email IS NULL
           OR (contact_email = lower(contact_email)
               AND char_length(contact_email) BETWEEN 6 AND 254
               AND contact_email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]{2,}$')),
  CONSTRAINT ad_request_target_url_http CHECK (target_url IS NULL OR target_url ~* '^https?://'),
  CONSTRAINT ad_request_image_dims CHECK (
    image_url IS NULL
    OR (coalesce(image_width, 0) > 0 AND coalesce(image_height, 0) > 0)
  ),
  CONSTRAINT ad_request_contact_present
    CHECK (NULLIF(btrim(contact_email), '') IS NOT NULL OR NULLIF(btrim(contact_phone), '') IS NOT NULL),
  CONSTRAINT ad_request_phone_length
    CHECK (contact_phone IS NULL OR char_length(contact_phone) BETWEEN 6 AND 32),
  CONSTRAINT ad_request_message_length
    CHECK (message IS NULL OR char_length(message) <= 1000)
);

-- صف بازبینی: «در انتظار»ها همیشه با یک ایندکس جزئی سریع خوانده می‌شوند.
CREATE INDEX IF NOT EXISTS idx_ad_requests_pending
  ON ad_requests (created_at DESC)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_ad_requests_created_at
  ON ad_requests (created_at DESC);

DROP TRIGGER IF EXISTS trg_ad_requests_updated ON ad_requests;
CREATE TRIGGER trg_ad_requests_updated
  BEFORE UPDATE ON ad_requests
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE ad_requests IS 'درخواست‌های تبلیغات سایت؛ فقط با تأیید مدیر منتشر می‌شوند';
COMMENT ON COLUMN ad_requests.creative_id IS 'کریتیو ساخته‌شده هنگام تأیید؛ پس از حذف آگهی NULL می‌شود';

-- حذف آگهی تأییدشده از تب «تبلیغات» باید ممکن باشد. FK با ON DELETE SET NULL فقط
-- ارجاع را پاک می‌کند، ولی قید «approved ⇒ creative_id NOT NULL» این حذف را با
-- خطای 500 می‌شکست. تأیید همیشه در همان تراکنش کریتیو می‌سازد؛ بنابراین این قید
-- لازم نیست و روی دیتابیس‌های قبلی هم برداشته می‌شود.
ALTER TABLE ad_requests DROP CONSTRAINT IF EXISTS ad_request_approved_has_creative;
