// سلول CSV: نقل‌قول‌گذاری استاندارد + خنثی‌سازی فرمول.
// اکسل/شیت سلولی را که با = + - @ یا تب/CR شروع شود فرمول می‌خواند، حتی وقتی
// داخل نقل‌قول باشد؛ یک آپاستروف ابتدایی آن را متن ساده می‌کند.
const FORMULA_PREFIX = /^[=+\-@\t\r]/

export function csvCell(value) {
  const text = String(value ?? '')
  const safe = FORMULA_PREFIX.test(text) ? `'${text}` : text
  return `"${safe.replace(/"/g, '""')}"`
}
