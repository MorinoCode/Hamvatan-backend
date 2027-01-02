const numberFormatter = new Intl.NumberFormat('fa-IR', { maximumFractionDigits: 0 })

export const EMPLOYMENT_TYPES = {
  full_time: 'full-time',
  part_time: 'part-time',
  remote: 'remote',
  internship: 'internship',
  temporary: 'temporary',
}

export const CREATIVE_TYPES = {
  banner: 'banner',
  sponsored_card: 'sponsored-card',
  text_link: 'text-link',
}

const SALARY_PERIODS = {
  hour: 'ساعت',
  month: 'ماه',
  year: 'سال',
  total: 'کل',
}

const CURRENCY_LABELS = { SEK: 'کرون' }
const SUMMARY_MAX_LENGTH = 160

export function toIso(value) {
  return value ? new Date(value).toISOString() : null
}

export function currencyLabel(code) {
  return CURRENCY_LABELS[code] ?? code
}

export function summarizeDescription(value, maxLength = SUMMARY_MAX_LENGTH) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= maxLength) return text

  const slice = text.slice(0, maxLength)
  const boundary = slice.lastIndexOf(' ')
  const cut = boundary >= Math.floor(maxLength * 0.6) ? slice.slice(0, boundary) : slice
  return `${cut.trimEnd()}…`
}

export function splitParagraphs(text) {
  return String(text ?? '')
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
}

export function formatSalary(row) {
  const min = row.salary_min === null ? null : Number(row.salary_min)
  const max = row.salary_max === null ? null : Number(row.salary_max)
  if (min === null && max === null) return null

  const amount =
    min !== null && max !== null && min !== max
      ? `${numberFormatter.format(min)} تا ${numberFormatter.format(max)}`
      : numberFormatter.format(min ?? max)

  const period = SALARY_PERIODS[row.salary_period]
  return `${amount} ${currencyLabel(row.salary_currency)}${period ? ` در ${period}` : ''}`
}

export function formatClassifiedPrice(row) {
  if (row.price_type === 'free') return 'رایگان'
  if (row.price_amount === null) return row.price_type === 'negotiable' ? 'توافقی' : null

  const suffix = row.price_type === 'per_month' ? ' در ماه' : ''
  return `${numberFormatter.format(Number(row.price_amount))} ${currencyLabel(row.currency)}${suffix}`
}
