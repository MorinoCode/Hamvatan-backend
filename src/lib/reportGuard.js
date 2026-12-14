import { config } from '../config.js'
import { pool } from '../db/pool.js'
import { HttpError } from './httpError.js'

// محافظ گزارش‌ها: هر درخواست گزارش چند aggregate روی پنجره تاریخ می‌زند. اگر
// چند مدیر هم‌زمان صفحه را تازه کنند، این کوئری‌های سنگین می‌توانند pool را پر
// کنند و بقیه‌ی API را پشت صف نگه دارند. سه محدودیت اینجا اعمال می‌شود:
//   ۱) سقف هم‌زمانی + صف کوتاه با مهلت (بیشتر از آن ۵۰۳ تمیز، نه صف بی‌پایان).
//   ۲) کوئری‌ها سریال روی یک اتصال و با timeout کوتاه‌تر از pool اجرا می‌شوند.
//   ۳) کش کوتاه بر اساس بازه/کمپین تا درخواست تکراری اصلاً به دیتابیس نرسد.

const PG_QUERY_CANCELED = '57014'

export class ReportBusyError extends Error {
  constructor(message = 'ظرفیت هم‌زمانی گزارش پر است') {
    super(message)
    this.name = 'ReportBusyError'
  }
}

export class ReportTimeoutError extends Error {
  constructor(message = 'گزارش از مهلت اجرا عبور کرد') {
    super(message)
    this.name = 'ReportTimeoutError'
  }
}

export function createConcurrencyLimiter({ max, queueTimeoutMs }) {
  const limit = Math.max(1, Math.trunc(max))
  let active = 0
  const waiters = []

  function release() {
    active = Math.max(0, active - 1)
    const next = waiters.shift()
    if (next) {
      active += 1
      next.resolve()
    }
  }

  return {
    get active() {
      return active
    },
    get waiting() {
      return waiters.length
    },
    async run(task) {
      if (active < limit) {
        active += 1
      } else {
        if (!(queueTimeoutMs > 0)) throw new ReportBusyError()

        await new Promise((resolve, reject) => {
          // فقط یکی از این دو مسیر اجرا می‌شود: resolve تایمر را کنسل می‌کند و
          // تایمر هم waiter را از صف برمی‌دارد؛ پس پرچم settled لازم نیست.
          const waiter = {
            resolve: () => {
              clearTimeout(timer)
              resolve()
            },
          }
          const timer = setTimeout(() => {
            const index = waiters.indexOf(waiter)
            if (index >= 0) waiters.splice(index, 1)
            reject(new ReportBusyError())
          }, queueTimeoutMs)
          waiters.push(waiter)
        })
      }

      try {
        return await task()
      } finally {
        release()
      }
    },
  }
}

export function createTtlCache({ ttlMs, maxEntries = 50, now = () => Date.now() }) {
  const entries = new Map()

  return {
    get size() {
      return entries.size
    },
    get(key) {
      const entry = entries.get(key)
      if (!entry) return undefined
      if (entry.expiresAt <= now()) {
        entries.delete(key)
        return undefined
      }
      return entry.value
    },
    set(key, value) {
      if (!(ttlMs > 0)) return
      if (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value
        entries.delete(oldest)
      }
      entries.set(key, { value, expiresAt: now() + ttlMs })
    },
    clear() {
      entries.clear()
    },
  }
}

/**
 * تراکنش فقط-خواندنی با `statement_timeout` محلی: کوئری کند گزارش روی همین
 * اتصال کشته می‌شود و بقیه‌ی pool آزاد می‌ماند.
 */
export async function withReportTransaction(
  { statementTimeoutMs = config.reports.statementTimeoutMs, connect = () => pool.connect() },
  task,
) {
  const client = await connect()
  // خطای release نباید ۵۰۳/مهلت گزارش را به خطای مبهم تبدیل کند.
  const release = () => {
    try {
      client.release()
    } catch {
      // عمداً بلعیده می‌شود؛ pool اتصال را کنار می‌گذارد.
    }
  }

  try {
    await client.query('BEGIN READ ONLY')
    await client.query("SELECT set_config('statement_timeout', $1, true)", [
      `${Math.max(1, Math.trunc(statementTimeoutMs))}ms`,
    ])
    const result = await task(client)
    await client.query('COMMIT')
    release()
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    release()
    if (error?.code === PG_QUERY_CANCELED) throw new ReportTimeoutError()
    throw error
  }
}

/**
 * اجرای گزارش با محدودیت هم‌زمانی و کش کوتاه. خطاهای ظرفیت/مهلت به ۵۰۳ با
 * Retry-After تبدیل می‌شوند تا پنل بتواند پیام روشن نشان دهد.
 */
export function createReportGuard({
  maxConcurrent = config.reports.maxConcurrent,
  queueTimeoutMs = config.reports.queueTimeoutMs,
  cacheTtlMs = config.reports.cacheTtlMs,
  statementTimeoutMs = config.reports.statementTimeoutMs,
  connect = () => pool.connect(),
} = {}) {
  const limiter = createConcurrencyLimiter({ max: maxConcurrent, queueTimeoutMs })
  const cache = createTtlCache({ ttlMs: cacheTtlMs })

  return {
    limiter,
    cache,
    async run(key, task) {
      const cached = cache.get(key)
      if (cached !== undefined) return cached

      try {
        const value = await limiter.run(() =>
          withReportTransaction({ statementTimeoutMs, connect }, task),
        )
        cache.set(key, value)
        return value
      } catch (error) {
        if (error instanceof ReportBusyError) {
          throw new HttpError(503, 'گزارش‌ها همین حالا شلوغ است؛ چند لحظه بعد دوباره تلاش کنید', {
            code: 'report_busy',
            headers: { 'Retry-After': '2' },
          })
        }
        if (error instanceof ReportTimeoutError) {
          throw new HttpError(503, 'اجرای گزارش طولانی شد؛ بازه‌ی تاریخ را کوتاه‌تر کنید', {
            code: 'report_timeout',
            headers: { 'Retry-After': '2' },
          })
        }
        throw error
      }
    },
  }
}

export const reportGuard = createReportGuard()
