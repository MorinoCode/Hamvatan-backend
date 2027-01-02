function escapeLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

/** خروجی متنی سازگار با Prometheus (text exposition format 0.0.4). */
export function formatPrometheusMetrics(snapshot, latencyBucketsMs, { version = '0.0.0', pool = null } = {}) {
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
    latencyBucketsMs.forEach((le, index) => {
      push(
        `tillsamans_http_request_duration_ms_bucket{route="${escapeLabel(item.route)}",le="${le}"} ${
          item.buckets[index]
        }`,
      )
    })
    push(
      `tillsamans_http_request_duration_ms_bucket{route="${escapeLabel(item.route)}",le="+Inf"} ${
        item.buckets[latencyBucketsMs.length]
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
