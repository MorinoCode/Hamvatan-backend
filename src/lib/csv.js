// سلول CSV: نقل‌قول‌گذاری استاندارد + خنثی‌سازی فرمول و کاراکترهای کنترلی.
// اکسل/شیت سلولی را که با = + - @ یا تب/CR (حتی پس از فاصله) شروع شود
// فرمول می‌خواند؛ یک آپاستروف ابتدایی آن را متن ساده می‌کند.
const FORMULA_PREFIX = /^[\s\x00-\x1f]*[=+\-@\t\r]/
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g

export function csvCell(value) {
  const text = String(value ?? '').replace(CONTROL_CHARS, '')
  const safe = FORMULA_PREFIX.test(text) ? `'${text}` : text
  return `"${safe.replace(/"/g, '""')}"`
}
