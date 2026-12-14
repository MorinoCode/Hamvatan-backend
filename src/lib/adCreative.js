import { HttpError } from './httpError.js'

/**
 * قواعد وابسته به هم قالب آگهی.
 *
 * تبلیغ ساخته‌شده در پنل می‌تواند فقط تصویر، فقط متن، یا هر دو را داشته باشد؛
 * عنوان، زیرنویس، تصویر و لینک همه اختیاری‌اند (تصمیم محصول). فقط اگر تصویری
 * داده شد باید ابعادش هم بیاید تا چیدمان صفحه نپرد.
 *
 * درخواست عمومی سایت هنوز محتوای کامل می‌خواهد (`requireContent: true`) تا
 * صف بازبینی پر از ردیف‌های خالی نشود.
 */
export function assertCreativeConsistent(creative, { requireContent = false } = {}) {
  const fields = {}

  if (requireContent) {
    if (creative.type === 'banner') {
      if (!creative.imageUrl) fields.imageUrl = 'تبلیغ بنری باید تصویر داشته باشد'
      if (!creative.imageWidth || !creative.imageHeight) {
        fields.imageWidth = 'عرض و ارتفاع تصویر بنر را وارد کنید'
      }
    } else if (!creative.title) {
      fields.title = 'برای این قالب، عنوان الزامی است'
    }
  }

  // بدون توجه به الزام محتوا: تصویر بدون ابعاد نامعتبر است (جلوگیری از CLS).
  if (creative.imageUrl && (!creative.imageWidth || !creative.imageHeight)) {
    fields.imageWidth = 'برای تصویر، عرض و ارتفاع را وارد کنید'
  }

  if (Object.keys(fields).length) {
    throw new HttpError(422, 'اطلاعات ارسالی معتبر نیست', { code: 'validation_failed', fields })
  }
}
