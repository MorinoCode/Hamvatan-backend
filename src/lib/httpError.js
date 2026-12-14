// خطای قابل نمایش به کلاینت: پیام فارسی + کد ماشین‌خوان + خطای هر فیلد.
export class HttpError extends Error {
  constructor(statusCode, message, { code = 'error', fields, headers, details } = {}) {
    super(message)
    this.name = 'HttpError'
    this.statusCode = statusCode
    this.code = code
    this.fields = fields
    this.headers = headers
    // دادهٔ ساخت‌یافتهٔ اختیاری (مثل اطلاعات کوتاه آگهی منقضی)؛ هرگز جای
    // پیام/کد را نمی‌گیرد و فقط وقتی مقدار دارد در پاسخ می‌آید.
    this.details = details
  }
}
