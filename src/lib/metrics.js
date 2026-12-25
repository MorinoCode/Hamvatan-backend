import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { config } from '../config.js'
import { normalizeAddressForRateLimit } from './rateLimitKey.js'

const IP_HASH_SECRET = process.env.METRICS_IP_SECRET?.trim() || randomBytes(32).toString('hex')
const MAX_SECURITY_IPS_PER_MINUTE = 500

// متریک سبک در حافظه‌ی پروسه، بدون وابستگی تازه:
//   - شمارش درخواست‌ها به تفکیک مسیر/متد/کد وضعیت (routeOptions.url، نه URL خام؛
//     پس شناسه‌ها و توکن‌ها وارد برچسب نمی‌شوند).
//   - هیستوگرام تأخیر هر مسیر برای /metrics.
//   - حلقه‌ی محدود آخرین تأخیرها برای p95 اخیر و هشدار.
//   - شمارش 429 در پنجره‌ی دقیقه‌ای برای هشدار «موج محدودسازی».
//
// شمارنده‌ها با ری‌استارت صفر می‌شوند؛ متریک تجاری نیست، سیگنال عملیاتی است.

export const LATENCY_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000]
const MAX_ROUTES = 200
const RING_SIZE = 1024
const MAX_WINDOW_MINUTES = 60

const httpCounters = new Map()
const routeDurations = new Map()
const limitedTotals = new Map()
const suppressedAdEvents = new Map()
// رویداد امنیتی (۴۰۱/۴۰۳/۴۲۹) بر اساس hash IP، نه IP خام؛ IP در حافظه می‌ماند.
const securityMinutes = new Map()
const securityTotals = new Map()
let auditChain = { broken: 0, rows: 0, checkedAt: null }
const limitedMinutes = new Map()

const ring = new Float64Array(RING_SIZE)
let ringIndex = 0
let ringCount = 0

function routeKey(route) {
  if (routeDurations.size >= MAX_ROUTES && !routeDurations.has(route)) return 'other'
  return route
}

function durationFor(route) {
  let entry = routeDurations.get(route)
  if (!entry) {
    entry = { count: 0, sumMs: 0, buckets: new Array(LATENCY_BUCKETS_MS.length + 1).fill(0) }
    routeDurations.set(route, entry)
  }
  return entry
}

export function recordRequest({ method, route, statusCode, durationMs }) {
  const safeRoute = routeKey(String(route ?? 'unmatched'))
  const key = `${String(method ?? 'GET')} ${safeRoute} ${String(statusCode)}`
  httpCounters.set(key, (httpCounters.get(key) ?? 0) + 1)

  const duration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0
  const entry = durationFor(safeRoute)
  entry.count += 1
  entry.sumMs += duration
  for (let index = 0; index < LATENCY_BUCKETS_MS.length; index += 1) {
    if (duration <= LATENCY_BUCKETS_MS[index]) entry.buckets[index] += 1
  }
  entry.buckets[LATENCY_BUCKETS_MS.length] += 1

  ring[ringIndex] = duration
  ringIndex = (ringIndex + 1) % RING_SIZE
  ringCount = Math.min(ringCount + 1, RING_SIZE)
}

export function recordRateLimited({ route }) {
  const safeRoute = String(route ?? 'unmatched')
  limitedTotals.set(safeRoute, (limitedTotals.get(safeRoute) ?? 0) + 1)

  const minute = Math.floor(Date.now() / 60_000)
  limitedMinutes.set(minute, (limitedMinutes.get(minute) ?? 0) + 1)
  pruneWindow(Date.now())
}

export function hashClientIp(ip) {
  const normalized = normalizeAddressForRateLimit(ip)
  return createHmac('sha256', IP_HASH_SECRET).update(normalized).digest('hex').slice(0, 24)
}

/** یک پاسخ ۴۰۱/۴۰۳/۴۲۹ برای هشدار «کاوش امنیتی» می‌شمارد. */
export function recordSecurityEvent({ ipHash, statusCode }) {
  const minute = Math.floor(Date.now() / 60_000)
  let bucket = securityMinutes.get(minute)
  if (!bucket) {
    bucket = new Map()
    securityMinutes.set(minute, bucket)
  }
  if (bucket.has(ipHash)) {
    bucket.set(ipHash, (bucket.get(ipHash) ?? 0) + 1)
  } else if (bucket.size < MAX_SECURITY_IPS_PER_MINUTE) {
    bucket.set(ipHash, 1)
  } else {
    // جایگزینی کم‌تکرارترین IP تا مهاجم با ساخت ۵۰۰ آدرس تصادفی نتواند هشدار را کور کند.
    let lowestKey = null
    let lowestCount = Infinity
    for (const [key, count] of bucket) {
      if (count < lowestCount) {
        lowestCount = count
        lowestKey = key
      }
    }
    if (lowestKey !== null) bucket.delete(lowestKey)
    bucket.set(ipHash, 1)
  }

  const status = String(statusCode)
  securityTotals.set(status, (securityTotals.get(status) ?? 0) + 1)
  pruneWindow(Date.now())
}

/** پرتکرارترین IPهای hash‌شده در پنجره‌ی اخیر (حداکثر ۵ مورد). */
export function securityBurstsInWindow({
  now = Date.now(),
  windowMinutes = config.metrics.windowMinutes,
} = {}) {
  pruneWindow(now)
  const newest = Math.floor(now / 60_000)
  const oldest = newest - Math.max(1, windowMinutes) + 1
  const acc = new Map()

  for (const [minute, bucket] of securityMinutes) {
    if (minute < oldest || minute > newest) continue
    for (const [ipHash, count] of bucket) acc.set(ipHash, (acc.get(ipHash) ?? 0) + count)
  }

  return [...acc]
    .map(([ipHash, count]) => ({ ipHash, count }))
    .sort((left, right) => right.count - left.count)
    .slice(0, 5)
}

/** نتیجه‌ی آخرین بررسی زنجیره‌ی audit (job روزانه). */
export function recordAuditChainCheck({ broken, rows = 0, checkedAt = new Date() }) {
  auditChain = {
    broken: Math.max(0, Number(broken) || 0),
    rows: Math.max(0, Number(rows) || 0),
    checkedAt: checkedAt.toISOString(),
  }
}

export function auditChainStatus() {
  return { ...auditChain }
}

/** رویداد تبلیغی که به دلیل dedupe/سقف ثبت نشد؛ سیگنال دستکاری گزارش. */
export function recordAdEventSuppressed({ reason }) {
  const key = String(reason ?? 'unknown')
  suppressedAdEvents.set(key, (suppressedAdEvents.get(key) ?? 0) + 1)
}

function pruneWindow(now) {
  const oldest = Math.floor(now / 60_000) - MAX_WINDOW_MINUTES
  for (const minute of limitedMinutes.keys()) {
    if (minute < oldest) limitedMinutes.delete(minute)
  }
  for (const minute of securityMinutes.keys()) {
    if (minute < oldest) securityMinutes.delete(minute)
  }
}

/** تعداد 429 در `windowMinutes` دقیقه‌ی اخیر (شامل دقیقه‌ی جاری). */
export function rateLimitedInWindow({ now = Date.now(), windowMinutes = config.metrics.windowMinutes } = {}) {
  pruneWindow(now)
  const newest = Math.floor(now / 60_000)
  const oldest = newest - Math.max(1, windowMinutes) + 1
  let total = 0
  for (const [minute, count] of limitedMinutes) {
    if (minute >= oldest && minute <= newest) total += count
  }
  return total
}

/** p95 تأخیر روی آخرین نمونه‌های ثبت‌شده (حداکثر ۱۰۲۴ نمونه)؛ null اگر نمونه‌ای نیست. */
export function latencyP95() {
  if (ringCount === 0) return null
  const values = Array.from(ring.slice(0, ringCount)).sort((a, b) => a - b)
  const index = Math.min(values.length - 1, Math.ceil(values.length * 0.95) - 1)
  return Math.round(values[index] * 100) / 100
}

export function collectMetrics({ now = Date.now() } = {}) {
  pruneWindow(now)
  return {
    requests: [...httpCounters].map(([key, count]) => {
      const [method, route, status] = key.split(' ')
      return { method, route, status, count }
    }),
    latency: [...routeDurations].map(([route, entry]) => ({
      route,
      count: entry.count,
      sumMs: entry.sumMs,
      buckets: [...entry.buckets],
    })),
    rateLimited: [...limitedTotals].map(([route, count]) => ({ route, count })),
    adEventsSuppressed: [...suppressedAdEvents].map(([reason, count]) => ({ reason, count })),
    security: {
      events: [...securityTotals].map(([status, count]) => ({ status, count })),
      bursts: securityBurstsInWindow({ now }),
      auditChain: auditChainStatus(),
    },
    window: {
      minutes: config.metrics.windowMinutes,
      rateLimited: rateLimitedInWindow({ now }),
      p95Ms: latencyP95(),
      samples: ringCount,
    },
  }
}

function escapeLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

/** خروجی متنی سازگار با Prometheus (text exposition format 0.0.4). */
export function prometheusText(snapshot, { version = '0.0.0', pool = null } = {}) {
  const lines = []
  const push = (line) => lines.push(line)

  push('# HELP tillsamans_http_requests_total تعداد درخواست‌های HTTP به تفکیک مسیر و کد وضعیت.')
  push('# TYPE tillsamans_http_requests_total counter')
  for (const item of snapshot.requests) {
    push(
      `tillsamans_http_requests_total{method="${escapeLabel(item.method)}",route="${escapeLabel(
        item.route,
      )}",status="${escapeLabel(item.status)}"} ${item.count}`,
    )
  }

  push('# HELP tillsamans_http_request_duration_ms هیستوگرام تأخیر پاسخ به میلی‌ثانیه.')
  push('# TYPE tillsamans_http_request_duration_ms histogram')
  for (const item of snapshot.latency) {
    LATENCY_BUCKETS_MS.forEach((le, index) => {
      push(
        `tillsamans_http_request_duration_ms_bucket{route="${escapeLabel(item.route)}",le="${le}"} ${
          item.buckets[index]
        }`,
      )
    })
    push(
      `tillsamans_http_request_duration_ms_bucket{route="${escapeLabel(item.route)}",le="+Inf"} ${
        item.buckets[LATENCY_BUCKETS_MS.length]
      }`,
    )
    push(`tillsamans_http_request_duration_ms_sum{route="${escapeLabel(item.route)}"} ${item.sumMs}`)
    push(`tillsamans_http_request_duration_ms_count{route="${escapeLabel(item.route)}"} ${item.count}`)
  }

  push('# HELP tillsamans_rate_limited_total پاسخ‌های 429 به تفکیک مسیر.')
  push('# TYPE tillsamans_rate_limited_total counter')
  for (const item of snapshot.rateLimited) {
    push(`tillsamans_rate_limited_total{route="${escapeLabel(item.route)}"} ${item.count}`)
  }

  push('# HELP tillsamans_security_events_total پاسخ‌های ۴۰۱/۴۰۳/۴۲۹ به تفکیک کد وضعیت.')
  push('# TYPE tillsamans_security_events_total counter')
  for (const item of snapshot.security?.events ?? []) {
    push(`tillsamans_security_events_total{status="${escapeLabel(item.status)}"} ${item.count}`)
  }

  push('# HELP tillsamans_security_ip_bursts تعداد رویداد امنیتی پنجره‌ی اخیر به تفکیک IP hash‌شده.')
  push('# TYPE tillsamans_security_ip_bursts gauge')
  for (const item of snapshot.security?.bursts ?? []) {
    push(`tillsamans_security_ip_bursts{ip_hash="${escapeLabel(item.ipHash)}"} ${item.count}`)
  }

  push('# HELP tillsamans_audit_chain_broken ردیف‌های audit که زنجیره‌ی hash آن‌ها نمی‌خواند.')
  push('# TYPE tillsamans_audit_chain_broken gauge')
  push(`tillsamans_audit_chain_broken ${snapshot.security?.auditChain?.broken ?? 0}`)

  push('# HELP tillsamans_ad_events_suppressed_total رویدادهای تبلیغی که به دلیل dedupe/سقف ثبت نشدند.')
  push('# TYPE tillsamans_ad_events_suppressed_total counter')
  for (const item of snapshot.adEventsSuppressed ?? []) {
    push(`tillsamans_ad_events_suppressed_total{reason="${escapeLabel(item.reason)}"} ${item.count}`)
  }

  push('# HELP tillsamans_rate_limited_window پاسخ‌های 429 در پنجره‌ی اخیر.')
  push('# TYPE tillsamans_rate_limited_window gauge')
  push(`tillsamans_rate_limited_window{minutes="${snapshot.window.minutes}"} ${snapshot.window.rateLimited}`)

  push('# HELP tillsamans_latency_p95_ms صدک ۹۵ تأخیر روی نمونه‌های اخیر.')
  push('# TYPE tillsamans_latency_p95_ms gauge')
  push(`tillsamans_latency_p95_ms ${snapshot.window.p95Ms ?? 0}`)

  push('# HELP tillsamans_build_info نسخه‌ی در حال اجرا.')
  push('# TYPE tillsamans_build_info gauge')
  push(`tillsamans_build_info{version="${escapeLabel(version)}"} 1`)

  if (pool) {
    push('# HELP tillsamans_db_pool_connections وضعیت pool اتصال دیتابیس.')
    push('# TYPE tillsamans_db_pool_connections gauge')
    push(`tillsamans_db_pool_connections{state="total"} ${pool.total ?? 0}`)
    push(`tillsamans_db_pool_connections{state="idle"} ${pool.idle ?? 0}`)
    push(`tillsamans_db_pool_connections{state="waiting"} ${pool.waiting ?? 0}`)
  }

  return `${lines.join('\n')}\n`
}

/**
 * هشدارهای زمان اجرا برای `/api/health/slo`. آستانه‌ی موج 429 و p95 از config
 * می‌آید؛ حداقل تعداد نمونه جلوی هشدار از ترافیک ناچیز را می‌گیرد.
 */
export function evaluateRuntimeAlerts({
  now = Date.now(),
  rateLimitedAlert = config.metrics.rateLimitAlertPerWindow,
  p95AlertMs = config.metrics.latencyAlertMs,
  minSamples = config.metrics.latencyAlertMinSamples,
} = {}) {
  const alerts = []

  const limited = rateLimitedInWindow({ now })
  if (rateLimitedAlert > 0 && limited >= rateLimitedAlert) {
    alerts.push({
      code: 'rate_limited_burst',
      queue: null,
      severity: 'warning',
      oldestAgeSeconds: null,
      targetSeconds: null,
      rateLimited: limited,
      windowMinutes: config.metrics.windowMinutes,
      message: `در ${config.metrics.windowMinutes} دقیقه‌ی اخیر ${limited} پاسخ ۴۲۹ ثبت شده است (آستانه ${rateLimitedAlert})؛ احتمال اسپم/brute force.`,
    })
  }

  // کاوش امنیتی: یک IP که در پنجره‌ی کوتاه چندین ۴۰۱/۴۰۳/۴۲۹ گرفته است.
  const burstThreshold = config.metrics.securityBurstPerIp
  const [topBurst] = securityBurstsInWindow({ now })
  if (burstThreshold > 0 && topBurst && topBurst.count >= burstThreshold) {
    alerts.push({
      code: 'security_probe_burst',
      queue: null,
      severity: 'warning',
      oldestAgeSeconds: null,
      targetSeconds: null,
      ipHash: topBurst.ipHash,
      events: topBurst.count,
      windowMinutes: config.metrics.windowMinutes,
      message: `یک منبع (hash IP) در ${config.metrics.windowMinutes} دقیقه‌ی اخیر ${topBurst.count} پاسخ ۴۰۱/۴۰۳/۴۲۹ گرفته است (آستانه ${burstThreshold}).`,
    })
  }

  // دستکاری audit log: اگر زنجیره نخواند، احتمالاً ردیفی عوض/حذف شده است.
  const chain = auditChainStatus()
  if (chain.broken > 0) {
    alerts.push({
      code: 'audit_chain_broken',
      queue: null,
      severity: 'critical',
      oldestAgeSeconds: null,
      targetSeconds: null,
      brokenRows: chain.broken,
      checkedAt: chain.checkedAt,
      message: `${chain.broken} ردیف از audit log با زنجیره‌ی hash نمی‌خواند؛ احتمال دستکاری تاریخچه وجود دارد.`,
    })
  }

  const p95 = latencyP95()
  if (minSamples > 0 && ringCount >= minSamples && p95 !== null && p95 > p95AlertMs) {
    alerts.push({
      code: 'latency_p95_high',
      queue: null,
      severity: 'warning',
      oldestAgeSeconds: null,
      targetSeconds: null,
      p95Ms: p95,
      samples: ringCount,
      message: `صدک ۹۵ تأخیر پاسخ ${p95}ms است (آستانه ${p95AlertMs}ms روی ${ringCount} نمونه‌ی اخیر).`,
    })
  }

  return alerts
}

/** فقط برای تست‌ها: پاک‌کردن وضعیت در حافظه. */
export function resetMetrics() {
  httpCounters.clear()
  routeDurations.clear()
  limitedTotals.clear()
  limitedMinutes.clear()
  suppressedAdEvents.clear()
  securityMinutes.clear()
  securityTotals.clear()
  auditChain = { broken: 0, rows: 0, checkedAt: null }
  ring.fill(0)
  ringIndex = 0
  ringCount = 0
}

/** مقایسه‌ی ثابت‌زمان توکن متریک؛ با هش SHA-256 طول توکن هم نشت نمی‌کند. */
export function metricsTokenMatches(provided, expected) {
  const expectedText = String(expected ?? '')
  if (!expectedText.length) return false
  const a = createHash('sha256').update(String(provided ?? '')).digest()
  const b = createHash('sha256').update(expectedText).digest()
  return timingSafeEqual(a, b)
}
