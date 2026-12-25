import { createHash } from 'node:crypto'
import { config } from '../config.js'
import { query as dbQuery } from '../db/pool.js'

// محدودسازی ورود بر اساس حساب: مستقل از IP کار می‌کند تا credential stuffing
// از چند IP یا با ایمیل‌های ناموجود هم کند شود. ایمیل فقط به شکل hash ذخیره
// می‌شود، پس لو رفتن جدول فهرست ایمیل‌ها را نمی‌دهد.

const QUIET_RESET_INTERVAL = '1 day'

export function loginThrottleKey(email) {
  return createHash('sha256').update(String(email ?? '').trim().toLowerCase()).digest('hex')
}

/**
 * قفل نمایی: پنج شکست اول = پنجره‌ی پایه، هر پنج شکست بعدی دو برابر، با سقف.
 * خروجی دقیقه است.
 */
export function lockMinutesFor({
  failures,
  maxFailedLogins = config.auth.maxFailedLogins,
  baseMinutes = config.auth.lockMinutes,
  maxMinutes = config.auth.maxLockMinutes,
}) {
  const threshold = Math.max(1, Math.trunc(maxFailedLogins))
  if (failures < threshold) return 0

  const tier = Math.floor((failures - threshold) / threshold)
  const minutes = baseMinutes * 2 ** Math.max(0, tier)
  return Math.min(Math.max(1, Math.trunc(maxMinutes)), Math.max(1, Math.trunc(minutes)))
}

/** تأخیر تدریجی پاسخ: تلاش‌های پیاپی کند می‌شوند، کاربر عادی نه. */
export function progressiveDelayMs({
  failures,
  stepMs = config.auth.progressiveDelayMs,
  maxMs = config.auth.maxProgressiveDelayMs,
} = {}) {
  if (!(stepMs > 0) || failures < 2) return 0
  return Math.min(Math.max(0, Math.trunc(maxMs)), stepMs * (failures - 1))
}

export function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve()
}

/** وضعیت فعلی ایمیل؛ ردیف ناموجود یعنی بدون قفل. */
export async function readLoginThrottle({ email, runQuery = dbQuery }) {
  const { rows } = await runQuery(
    'SELECT failures, locked_until FROM login_throttles WHERE email_hash = $1',
    [loginThrottleKey(email)],
  )
  const row = rows[0]
  return {
    failures: Number(row?.failures ?? 0),
    lockedUntil: row?.locked_until ?? null,
  }
}

export function retryAfterSeconds(lockedUntil, now = Date.now()) {
  if (!lockedUntil) return 0
  return Math.max(1, Math.ceil((new Date(lockedUntil).getTime() - now) / 1000))
}

/**
 * یک شکست ثبت می‌کند (ایمیل موجود یا ناموجود) و در صورت رسیدن به آستانه، ایمیل
 * را قفل می‌کند. اگر آخرین شکست از یک روز قبل‌تر بوده، شمارنده از نو شروع می‌شود.
 */
export async function registerLoginFailure({
  email,
  runQuery = dbQuery,
  maxFailedLogins = config.auth.maxFailedLogins,
  baseMinutes = config.auth.lockMinutes,
  maxMinutes = config.auth.maxLockMinutes,
  now = new Date(),
}) {
  const key = loginThrottleKey(email)
  const threshold = Math.max(1, Math.trunc(maxFailedLogins))
  const safeBase = Math.max(1, Math.trunc(baseMinutes))
  const safeMax = Math.max(1, Math.trunc(maxMinutes))

  const { rows } = await runQuery(
    `INSERT INTO login_throttles (email_hash, failures, locked_until, first_failure_at, updated_at)
     VALUES (
       $1,
       1,
       CASE
         WHEN 1 < $3 THEN NULL
         ELSE now() + make_interval(mins => LEAST($5::int, $4::int))
       END,
       now(),
       now()
     )
     ON CONFLICT (email_hash) DO UPDATE
        SET failures = CASE
              WHEN login_throttles.updated_at < now() - ($2)::interval THEN 1
              ELSE login_throttles.failures + 1
            END,
            first_failure_at = CASE
              WHEN login_throttles.updated_at < now() - ($2)::interval THEN now()
              ELSE login_throttles.first_failure_at
            END,
            locked_until = CASE
              WHEN (CASE
                      WHEN login_throttles.updated_at < now() - ($2)::interval THEN 1
                      ELSE login_throttles.failures + 1
                    END) < $3 THEN NULL
              ELSE GREATEST(
                COALESCE(login_throttles.locked_until, now()),
                now() + make_interval(
                  mins => LEAST(
                    $5::double precision,
                    $4::double precision * power(
                      2::double precision,
                      LEAST(
                        31,
                        GREATEST(
                          0,
                          ((CASE
                              WHEN login_throttles.updated_at < now() - ($2)::interval THEN 1
                              ELSE login_throttles.failures + 1
                            END) - $3) / $3
                        )
                      )
                    )
                  )::int
                )
              )
            END,
            updated_at = now()
     RETURNING failures, locked_until`,
    [key, QUIET_RESET_INTERVAL, threshold, safeBase, safeMax],
  )

  const failures = Number(rows[0]?.failures ?? 1)
  const lockedUntil = rows[0]?.locked_until ?? null

  return { failures, lockedUntil, retryAfterSeconds: retryAfterSeconds(lockedUntil, now.getTime()) }
}

export async function clearLoginThrottle({ email, runQuery = dbQuery }) {
  await runQuery('DELETE FROM login_throttles WHERE email_hash = $1', [loginThrottleKey(email)])
}
