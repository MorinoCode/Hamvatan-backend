import { createHash, randomBytes } from 'node:crypto'
import { query as dbQuery } from '../db/pool.js'

// توکن بازیابی حساب: مقدار تصادفی ۳۲ بایتی در لینک ایمیل، فقط SHA-256 آن در
// `account_tokens`. مصرف با UPDATE شرطی انجام می‌شود تا یک‌بارمصرفی حتی با
// دو درخواست هم‌زمان تضمین شود.

export const ACCOUNT_TOKEN_PURPOSES = new Set(['password_reset', 'email_verification'])

export function createAccountTokenValue() {
  return randomBytes(32).toString('base64url')
}

export function hashAccountToken(token) {
  return `v1$${createHash('sha256').update(String(token)).digest('hex')}`
}

function assertPurpose(purpose) {
  if (!ACCOUNT_TOKEN_PURPOSES.has(purpose)) {
    throw new Error(`هدف توکن ناشناخته است: ${purpose}`)
  }
}

/**
 * توکن تازه می‌سازد و توکن‌های مصرف‌نشده‌ی قبلی همان هدف را باطل می‌کند.
 * اگر آخرین ارسال از `minIntervalSeconds` کمتر گذشته باشد، null برمی‌گردد تا
 * کسی نتواند با درخواست تکراری صندوق ایمیل کاربر را پر کند (روت همچنان پاسخ
 * یکسان می‌دهد).
 */
export async function issueAccountToken({
  userId,
  purpose,
  ttlMinutes,
  ip = null,
  minIntervalSeconds = 60,
  runQuery = dbQuery,
}) {
  assertPurpose(purpose)

  if (minIntervalSeconds > 0) {
    const { rows: recent } = await runQuery(
      `SELECT 1
         FROM account_tokens
        WHERE user_id = $1
          AND purpose = $2
          AND created_at > now() - make_interval(secs => $3::int)
        LIMIT 1`,
      [userId, purpose, minIntervalSeconds],
    )
    if (recent.length > 0) return null
  }

  await runQuery('DELETE FROM account_tokens WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL', [
    userId,
    purpose,
  ])

  const token = createAccountTokenValue()
  await runQuery(
    `INSERT INTO account_tokens (user_id, purpose, token_hash, expires_at, ip_address)
     VALUES ($1, $2, $3, now() + make_interval(mins => $4::int), $5)`,
    [userId, purpose, hashAccountToken(token), ttlMinutes, ip ?? null],
  )

  return token
}

/**
 * توکن را مصرف می‌کند و شناسه کاربر را برمی‌گرداند؛ null یعنی نامعتبر/منقضی/مصرف‌شده.
 * UPDATE اتمیک است، پس هیچ‌گاه دو مصرف موفق از یک توکن ممکن نیست.
 */
export async function consumeAccountToken({ token, purpose, ip, runQuery = dbQuery }) {
  assertPurpose(purpose)

  const value = String(token ?? '').trim()
  if (value.length < 20) return null

  const hashValue = hashAccountToken(value)

  const { rows } = await runQuery(
    `UPDATE account_tokens
        SET consumed_at = now()
      WHERE token_hash = ANY($1)
        AND purpose = $2
        AND consumed_at IS NULL
        AND expires_at > now()
        AND ip_address = $3
      RETURNING user_id`,
    [[hashValue, hashAccountToken(value.replace('v1$', ''))], purpose, ip ?? null],
  )

  return rows[0] ? String(rows[0].user_id) : null
}
