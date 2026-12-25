import { config } from '../config.js'
import { query as dbQuery } from '../db/pool.js'

// ذخیره‌ساز مشترک rate limit روی PostgreSQL. قرارداد store در
// `@fastify/rate-limit` ساده است: `incr(key, cb, timeWindow, max)` و `child(routeOptions)`.
//
// هر درخواست یک upsert در DB نمی‌زند. به‌جای آن، اولین درخواستِ هر کلید یک
// «بلوک» از شمارنده را در DB رزرو می‌کند (`hits += chunkSize`) و بقیه‌ی
// درخواست‌های همان بلوک در حافظه‌ی همان پروسه شمرده می‌شوند. با chunk پیش‌فرض
// ۲۰، نوشتن در DB به یک‌بیستم کاهش می‌یابد؛ همین برای ترافیک ۱۰۰k کاربر
// تفاوت بین «هر درخواست یک نوشتن» و «چند نوشتن در ثانیه» است.
//
// بهایش شمارش تقریبی است: هر نمونه تا chunkSize-1 شمارش اضافه دارد و یک نمونه
// ممکن است سهمیه را کمی زودتر تمام‌شده ببیند (خطا به سمت سخت‌گیری است، نه دور
// زدن سقف). سقف‌های تنگِ مسیرمحور بلوکِ کوچک‌تر از سقف می‌گیرند (`chunk =
// min(chunkSize, max)`) تا درخواست اول به‌خاطر رزرو دسته‌جمعی ۴۲۹ نگیرد.

/** namespace مسیر: خرج‌شدن سهمیه‌ی یک مسیر روی مسیر دیگر اثر ندارد. */
export function routeNamespace(routeInfo) {
  if (!routeInfo?.url) return 'global'
  return `${routeInfo.method ?? 'ANY'} ${routeInfo.url}`
}

/**
 * یک شمارش اتمیک در پنجره‌ی ثابت. هر پنجره با اولین درخواست شروع می‌شود و
 * `reset_at` تا پایان پنجره ثابت می‌ماند؛ پس شمارش بین نمونه‌ها قابل اتکاست.
 * `amount` اندازه‌ی بلوکِ رزروشده است (پیش‌فرض ۱: یک درخواست).
 */
export async function incrementRateLimitCounter({ namespace, key, windowMs, amount = 1, runQuery = dbQuery }) {
  const { rows } = await runQuery(
    `INSERT INTO rate_limit_counters (namespace, bucket_key, hits, reset_at)
     VALUES ($1, $2, $4::int, now() + make_interval(secs => $3::double precision / 1000))
     ON CONFLICT (namespace, bucket_key) DO UPDATE
        SET hits = CASE WHEN rate_limit_counters.reset_at <= now() THEN $4::int
                        ELSE rate_limit_counters.hits + $4::int END,
            reset_at = CASE WHEN rate_limit_counters.reset_at <= now()
                            THEN now() + make_interval(secs => $3::double precision / 1000)
                            ELSE rate_limit_counters.reset_at END
     RETURNING hits, (EXTRACT(EPOCH FROM (reset_at - now())) * 1000)::int AS ttl`,
    [namespace, key, windowMs, amount],
  )

  const row = rows[0]
  return { current: Number(row.hits), ttl: Math.max(0, Number(row.ttl)) }
}

// سقف حافظه‌ی بلوک‌ها؛ بالاتر از آن فقط کلیدهای منقضی پاک می‌شوند.
const MAX_TRACKED_KEYS = 10_000

export class PostgresRateLimitStore {
  constructor(options = {}) {
    this.namespace = options.routeNamespace ?? routeNamespace(options.routeInfo)
    // config این مقدار را با پیش‌فرض 20 پر می‌کند، پس fallback دومی لازم نیست.
    this.chunkSize = Math.max(1, Math.trunc(options.chunkSize ?? config.rateLimitStore.chunkSize))
    // برای تست: می‌توان شمارنده‌ی مشترک را دور زد/شمارد (پیش‌فرض همان pool).
    this.runQuery = options.runQuery ?? dbQuery
    // بلوک‌های محلیِ همین namespace: key → { base, reserved, used, resetAt }
    this.blocks = new Map()
    // رزرو در جریان هر کلید: درخواست‌های هم‌زمانِ یک کلید نباید هر کدام یک
    // بلوک جدید در DB رزرو کنند (وگرنه زیر بار انفجاری، نوشتن دوباره یک‌به‌ازای
    // هر درخواست می‌شود و سهمیه چند برابرِ واقعی مصرف می‌شود).
    this.pending = new Map()
  }

  child(routeOptions = {}) {
    return new PostgresRateLimitStore({
      routeInfo: routeOptions.routeInfo,
      routeNamespace: routeOptions.routeNamespace,
      chunkSize: this.chunkSize,
      runQuery: this.runQuery,
    })
  }

  /** بلوک‌های منقضی را دور می‌ریزد تا حافظه با تعداد کلیدها رشد نکند. */
  prune(now) {
    if (this.blocks.size < MAX_TRACKED_KEYS) return
    for (const [key, block] of this.blocks) {
      if (block.resetAt <= now) this.blocks.delete(key)
    }
    // اگر هنوز پر بود، قدیمی‌ترین‌ها بروند (بهترین تلاش؛ سقف دوباره از DB خوانده می‌شود).
    if (this.blocks.size >= MAX_TRACKED_KEYS) {
      const excess = this.blocks.size - MAX_TRACKED_KEYS + 1
      let removed = 0
      for (const key of this.blocks.keys()) {
        this.blocks.delete(key)
        removed += 1
        if (removed >= excess) break
      }
    }
  }

  async incr(key, callback, timeWindow, max) {
    try {
      callback(null, await this.take(String(key), Number(timeWindow), max))
    } catch (error) {
      callback(error)
    }
  }

  /** یک هیت از بلوک محلی برمی‌دارد و اگر بلوکی نبود، یک بلوک رزرو می‌کند. */
  async take(bucketKey, windowMs, max) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const now = Date.now()
      const block = this.blocks.get(bucketKey)

      // مسیر سریع: بلوک رزروشده هنوز باز است.
      if (block && block.resetAt > now && block.used < block.reserved) {
        block.used += 1
        return { current: block.base + block.used, ttl: block.resetAt - now }
      }

      // درخواست هم‌زمان دیگری همین حالا در حال رزرو است؛ صبر می‌کنیم و از
      // همان بلوک استفاده می‌کنیم.
      const inFlight = this.pending.get(bucketKey)
      if (inFlight) {
        await inFlight.catch(() => {})
        continue
      }

      const reservation = this.reserve(bucketKey, now, windowMs, max)
      this.pending.set(bucketKey, reservation)
      try {
        await reservation
      } finally {
        this.pending.delete(bucketKey)
      }
    }

    // فقط اگر رزرو مکرراً با هم تداخل کند (عملاً رخ نمی‌دهد) به اینجا می‌رسیم.
    throw new Error('رزرو شمارنده‌ی نرخ به نتیجه نرسید')
  }

  async reserve(bucketKey, now, windowMs, max) {
    const limit = Number.isFinite(max) && max > 0 ? Math.trunc(max) : this.chunkSize
    const reserved = Math.max(1, Math.min(this.chunkSize, limit))

    const result = await incrementRateLimitCounter({
      namespace: this.namespace,
      key: bucketKey,
      windowMs,
      amount: reserved,
      runQuery: this.runQuery,
    })
    const base = Math.max(0, result.current - reserved)
    // پنجره از قبل پر است: تا پایان پنجره بدون نوشتن دوباره در DB رد می‌شود.
    const overLimit = base >= limit
    const settledAt = Date.now()
    this.blocks.set(bucketKey, {
      base,
      reserved: overLimit ? Number.MAX_SAFE_INTEGER : reserved,
      used: 0,
      resetAt: settledAt + Math.max(1, result.ttl),
    })
    this.prune(settledAt)
  }
}
