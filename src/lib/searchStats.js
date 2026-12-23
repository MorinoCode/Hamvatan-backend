import { query } from '../db/pool.js'

// سنجش کیفیت جست‌وجوی عمومی: کدام عبارت‌ها جست‌وجو می‌شوند و کدام‌ها صفر نتیجه
// می‌دهند. مسئله‌ای که این فایل حل می‌کند: بدون شمارش «جست‌وجوی بینتیجه» معلوم
// نمی‌شود کدام دسته، مترادف یا شهر در محتوا کم است؛ شمارش queued در readiness
// هم فقط صف اعلان را نشان می‌دهد.
//
// قرارداد:
//  • ثبت فقط برای «اولین صفحه» (بدون cursor) و فقط وقتی `q` داریم انجام
//    می‌شود؛ ورق زدن نتیجه، جست‌وجوی تازه نیست و نباید آمار را باد کند.
//  • نوشتن هرگز درخواست کاربر را نمی‌شکند: خطا فقط warn می‌شود.
//  • هیچ دادهٔ شناسایی‌کننده‌ای ذخیره نمی‌شود؛ نه IP، نه شناسهٔ کاربر، نه UA.
//  • تجمیع روزانه در `search_stats_daily` (migration 037): یک ردیف برای هر
//    (روز، دامنه، دسته، عبارت) با شمارندهٔ searches/zero_results.

export const SEARCH_SCOPES = ['news', 'jobs', 'classifieds', 'businesses']

const MAX_TERM_LENGTH = 64
const WHITESPACE = /\s+/g

/**
 * عبارت را برای تجمیع نرمال می‌کند: فاصله‌های تکراری یکی می‌شوند و حروف لاتین
 * کوچک تا «Volvo» و «volvo» یک ردیف باشند. Persian case ندارد.
 */
export function normalizeSearchTerm(value) {
  return String(value ?? '')
    .replace(WHITESPACE, ' ')
    .trim()
    .toLowerCase()
    .slice(0, MAX_TERM_LENGTH)
}

function validScope(scope) {
  return SEARCH_SCOPES.includes(scope)
}

/**
 * یک جست‌وجو را در آمار روز ثبت می‌کند. مقدار برگشتی هرگز reject نمی‌شود؛
 * فراخوان‌ها می‌توانند `void recordSearchQuery(...)` بنویسند.
 */
export async function recordSearchQuery({ scope, term, category, zero, logger = console } = {}) {
  const normalized = normalizeSearchTerm(term)
  if (!validScope(scope) || normalized.length < 2) return false

  try {
    await query(
      `INSERT INTO search_stats_daily (scope, category, term, searches, zero_results)
       VALUES ($1, $2, $3, 1, $4)
       ON CONFLICT (day, scope, category, term) DO UPDATE
         SET searches = search_stats_daily.searches + 1,
             zero_results = search_stats_daily.zero_results + EXCLUDED.zero_results,
             last_seen_at = now()`,
      [scope, String(category ?? '').slice(0, 64), normalized, zero ? 1 : 0],
    )
    return true
  } catch (error) {
    // آمار نباید صفحهٔ عمومی را ۵۰۰ کند؛ لاگ کافی است.
    logger.warn?.({ err: error, scope }, 'search stats write failed')
    return false
  }
}

function rate(part, total) {
  return total > 0 ? Math.round((part / total) * 1000) / 1000 : 0
}

/**
 * گزارش شکاف‌های جست‌وجو: عباراتی که در بازهٔ اخیر بیشترین «بینتیجه» را
 * داشته‌اند، به‌همراه تفکیک هر دامنه. `zeroRate` کسری بین ۰ و ۱ است تا پنل
 * با همان `formatPercent` بقیهٔ صفحات نمایش دهد.
 */
export async function listSearchGaps({ days = 7, scope = null, limit = 20 } = {}) {
  const window = Math.min(Math.max(Number(days) || 7, 1), 90)
  const size = Math.min(Math.max(Number(limit) || 20, 1), 50)
  const scopeFilter = validScope(scope) ? scope : null

  const params = [window]
  let where = 'day >= current_date - ($1::int - 1)'
  if (scopeFilter) {
    params.push(scopeFilter)
    where += ` AND scope = $${params.length}`
  }

  const { rows: byScope } = await query(
    `SELECT scope,
            coalesce(sum(searches), 0)::int AS searches,
            coalesce(sum(zero_results), 0)::int AS zero_results,
            count(*)::int AS terms
       FROM search_stats_daily
      WHERE ${where}
      GROUP BY scope
      ORDER BY zero_results DESC, searches DESC`,
    params,
  )

  params.push(size)
  const { rows } = await query(
    `SELECT scope, category, term,
            sum(searches)::int AS searches,
            sum(zero_results)::int AS zero_results,
            max(last_seen_at) AS last_seen_at
       FROM search_stats_daily
      WHERE ${where}
      GROUP BY scope, category, term
     HAVING sum(zero_results) > 0
      ORDER BY zero_results DESC, searches DESC, term
      LIMIT $${params.length}`,
    params,
  )

  const scopes = byScope.map((row) => ({
    scope: row.scope,
    searches: Number(row.searches),
    zeroResults: Number(row.zero_results),
    terms: Number(row.terms),
    zeroRate: rate(Number(row.zero_results), Number(row.searches)),
  }))
  const totals = scopes.reduce(
    (acc, row) => ({
      searches: acc.searches + row.searches,
      zeroResults: acc.zeroResults + row.zeroResults,
      terms: acc.terms + row.terms,
    }),
    { searches: 0, zeroResults: 0, terms: 0 },
  )

  return {
    days: window,
    scope: scopeFilter,
    totals: { ...totals, zeroRate: rate(totals.zeroResults, totals.searches) },
    scopes,
    items: rows.map((row) => ({
      scope: row.scope,
      // دستهٔ خالی یعنی جست‌وجو بدون فیلتر دسته انجام شده است.
      category: row.category || null,
      term: row.term,
      searches: Number(row.searches),
      zeroResults: Number(row.zero_results),
      zeroRate: rate(Number(row.zero_results), Number(row.searches)),
      lastSeenAt: row.last_seen_at,
    })),
  }
}

/** نگهداشت: ردیف‌های قدیمی‌تر از بازه حذف می‌شوند (job روزانهٔ scheduler). */
export async function purgeSearchStats({ days = 90, logger = console } = {}) {
  const retention = Math.max(Number(days) || 90, 1)
  const { rowCount } = await query(
    'DELETE FROM search_stats_daily WHERE day < current_date - $1::int',
    [retention],
  )
  const result = { deleted: rowCount, retentionDays: retention }
  logger.info?.(result, 'search stats purge finished')
  return result
}
