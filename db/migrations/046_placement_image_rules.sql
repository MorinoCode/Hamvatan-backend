-- =============================================================================
-- ۰۴۶ — قواعد تصویر هر جایگاه در دیتابیس
--
-- تا پیش از این، قواعد نسبت/ابعاد تصویر فقط در پنل به‌صورت هشدار (constants در
-- adImageHealth.ts) بود و سرور هیچ بررسی‌ای نداشت؛ یعنی بنر با نسبت غلط با
-- وجود هشدار تأیید می‌شد. این جدول تنها منبع قواعد تصویر است: پنل آن را از
-- API جایگاه‌ها می‌گیرد و سرور در تأیید درخواست و ساخت/ذخیرهٔ آگهی همان را
-- اعمال می‌کند. allowed_types همچنان در ad_placements می‌ماند.
--
-- هر قاعده به (جایگاه، قالب) وابسته است چون یک جایگاه می‌تواند قالب‌های
-- متفاوت با قاب متفاوت بپذیرد (article-bottom: بنر ۳:۱ و کارت ۱۶:۹).
--
-- Grandfathering: این migration هیچ ردیف creative را تغییر نمی‌دهد و
-- is_active را دست نمی‌زند؛ آگهی‌های تأییدشدهٔ موجود (مثل بنر نمونهٔ ۹۷۰×۲۵۰)
-- همان‌طور زنده می‌مانند و فقط مسیرهای نوشتنِ تازه (تأیید درخواست، ساخت آگهی،
-- و ویرایشی که تصویر/قالب/جایگاه را عوض کند) گیت می‌شوند.
--
-- Guard: مقادیر با INSERT ... SELECT از allowed_types ساخته می‌شوند تا هیچ
-- جایگاه تصویرپذیری بدون قاعده نماند؛ scripts/check-placements.mjs (حالت DB)
-- و backend/test/adImageRules.test.mjs همین پوشش را دوباره بررسی می‌کنند.
-- =============================================================================

CREATE TABLE IF NOT EXISTS ad_placement_image_rules (
  placement_id smallint NOT NULL REFERENCES ad_placements (id) ON DELETE CASCADE,
  type         creative_type NOT NULL,
  -- نسبت عرض به ارتفاع قابی که سایت رندر می‌کند (مثلاً 3 = ۳:۱).
  aspect_ratio numeric(7, 4) NOT NULL CHECK (aspect_ratio > 0),
  min_width    integer NOT NULL CHECK (min_width > 0),
  min_height   integer NOT NULL CHECK (min_height > 0),
  -- اختلاف مجاز نسبت؛ ۰٫۱۵ یعنی ±۱۵٪.
  tolerance    numeric(5, 4) NOT NULL DEFAULT 0.1500
    CHECK (tolerance >= 0 AND tolerance < 1),
  PRIMARY KEY (placement_id, type)
);

COMMENT ON TABLE ad_placement_image_rules IS
  'تنها منبع قواعد تصویر هر جایگاه/قالب؛ پنل و سرور هر دو از همین می‌خوانند.';

-- بنر: قرارداد موجود پنل ۳:۱ با حداقل ۶۰۰×۲۰۰ و اختلاف مجاز ۱۵٪.
INSERT INTO ad_placement_image_rules (placement_id, type, aspect_ratio, min_width, min_height)
SELECT p.id, 'banner'::creative_type, 3.0000, 600, 200
  FROM ad_placements p
 WHERE 'banner' = ANY (p.allowed_types)
ON CONFLICT (placement_id, type) DO NOTHING;

-- کارت هم‌شکل محتوا: تصویر در AdSponsoredCard.css داخل قاب ۱۶:۹ رندر می‌شود
-- (`aspect-ratio: 16 / 9`, object-fit: cover)؛ پس همان نسبت قاعده است، نه ۳:۱.
INSERT INTO ad_placement_image_rules (placement_id, type, aspect_ratio, min_width, min_height)
SELECT p.id, 'sponsored_card'::creative_type, 1.7778, 480, 270
  FROM ad_placements p
 WHERE 'sponsored_card' = ANY (p.allowed_types)
ON CONFLICT (placement_id, type) DO NOTHING;

-- text_link تصویری رندر نمی‌کند و عمداً قاعده‌ای ندارد.
