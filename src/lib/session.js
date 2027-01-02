import { createHash, randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import { config } from '../config.js'
import { query } from '../db/pool.js'

// نشست = توکن تصادفی در کوکی HttpOnly + فقط hash آن در دیتابیس.
// اگر دیتابیس لو برود، توکن قابل استفاده‌ای در آن نیست.
export function createSessionToken() {
  return randomBytes(32).toString('base64url')
}

export function hashSessionToken(token) {
  return createHash('sha256').update(String(token)).digest('hex')
}

export function normalizeIp(value) {
  if (!value) return null
  const candidate = String(value).replace(/^::ffff:/, '')
  return isIP(candidate) ? candidate : null
}

const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/

const SESSION_SELECT = `
  SELECT s.id, s.user_id, s.last_used_at, s.step_up_until, s.mfa_verified_at,
         u.id AS account_id, u.email, u.display_name, u.role, u.totp_enabled_at,
         u.email_verified_at, u.created_at, (u.password_hash IS NOT NULL) AS has_password
    FROM user_sessions s
    JOIN users u ON u.id = s.user_id
   WHERE s.token_hash = $1
     AND s.revoked_at IS NULL
     AND s.expires_at > now()
     AND u.status = 'active'
`

export async function issueSession({ userId, ip, userAgent, mfaVerified = false, runQuery = query }) {
  const token = createSessionToken()
  const tokenHash = hashSessionToken(token)
  const { rows } = await runQuery(
    `INSERT INTO user_sessions (user_id, token_hash, ip_address, user_agent, expires_at, mfa_verified_at)
     VALUES ($1, $2, $3, $4, now() + ($5 || ' days')::interval, CASE WHEN $6 THEN now() ELSE NULL END)
     RETURNING id, expires_at`,
    [
      userId,
      tokenHash,
      normalizeIp(ip),
      userAgent ? String(userAgent).slice(0, 300) : null,
      String(config.session.ttlDays),
      Boolean(mfaVerified),
    ],
  )
  return { token, tokenHash, session: rows[0] }
}

/** نشست معتبر را از کوکی می‌خواند و روی request می‌گذارد. توکن هیچ‌وقت لاگ نمی‌شود. */
export async function attachSession(request, reply) {
  const token = request.cookies?.[config.session.cookieName]
  if (!token) return
  if (typeof token !== 'string' || !SESSION_TOKEN_PATTERN.test(token)) {
    reply?.clearCookie?.(config.session.cookieName, { path: '/' })
    return
  }

  const tokenHash = hashSessionToken(token)
  const { rows } = await query(SESSION_SELECT, [tokenHash])
  const row = rows[0]

  if (!row) {
    // کوکی مرده (منقضی/باطل‌شده یا حساب غیرفعال) از مرورگر پاک می‌شود.
    reply?.clearCookie?.(config.session.cookieName, { path: '/' })
    return
  }

  request.authUser = {
    id: String(row.account_id),
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    // همان شکل کاربر در login/signup؛ بدون این، /account پس از رفرش «ایمیل تأییدنشده» نشان می‌داد.
    emailVerified: Boolean(row.email_verified_at),
    hasPassword: Boolean(row.has_password),
    createdAt: row.created_at,
    // پنل از همین دو فیلد برای «۲FA اجباری» و «تأیید مجدد» استفاده می‌کند.
    twoFactorEnabled: Boolean(row.totp_enabled_at && row.mfa_verified_at),
    stepUpUntil: row.step_up_until ?? null,
  }
  request.sessionTokenHash = tokenHash

  // last_used_at حداکثر هر یک ساعت به‌روز می‌شود تا مسیر خواندن سبک بماند.
  if (Date.now() - new Date(row.last_used_at).getTime() > 60 * 60 * 1000) {
    await query('UPDATE user_sessions SET last_used_at = now() WHERE id = $1', [row.id]).catch(() => {})
  }
}

export async function revokeSession(tokenHash, { runQuery = query } = {}) {
  if (!tokenHash) return
  await runQuery('UPDATE user_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [tokenHash])
}

export async function revokeAllSessions(userId, { runQuery = query } = {}) {
  const { rowCount } = await runQuery(
    'UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
    [userId],
  )
  return rowCount ?? 0
}

export async function revokeOtherSessions(userId, keepTokenHash, { runQuery = query } = {}) {
  if (!keepTokenHash) return revokeAllSessions(userId, { runQuery })
  const { rowCount } = await runQuery(
    `UPDATE user_sessions
        SET revoked_at = now()
      WHERE user_id = $1
        AND token_hash <> $2
        AND revoked_at IS NULL`,
    [userId, keepTokenHash],
  )
  return rowCount ?? 0
}

/**
 * اجازه می‌دهد کاربر روی چند دستگاه (مثلاً موبایل و لپ‌تاپ) هم‌زمان وارد بماند،
 * اما نشست‌های فعال قدیمی‌تر از سقف مجاز (`maxActive`) را خودکار باطل می‌کند.
 */
export async function pruneExcessSessions(userId, maxActive = 10, { runQuery = query } = {}) {
  const limit = Math.max(1, Math.trunc(maxActive))
  const { rowCount } = await runQuery(
    `UPDATE user_sessions
        SET revoked_at = now()
      WHERE id IN (
        SELECT id
          FROM user_sessions
         WHERE user_id = $1
           AND revoked_at IS NULL
           AND expires_at > now()
         ORDER BY created_at DESC, id DESC
         OFFSET $2
      )`,
    [userId, limit],
  )
  return rowCount ?? 0
}

export function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: config.session.sameSite,
    secure: config.session.secureCookie,
    path: '/',
    maxAge: config.session.ttlDays * 24 * 60 * 60,
  }
}
