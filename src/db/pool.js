import pg from 'pg'
import { config } from '../config.js'

// یک Pool برای کل پروسه؛ تعداد اتصال‌ها کوچک نگه داشته می‌شود و
// در مقیاس با PgBouncer (transaction pooling) جلوتر می‌رود.
export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.db.poolMax,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  // جلوگیری از گیر کردن کوئری نامحدود (کوئری سنگین گزارش‌ها باید جدا تنظیم شود)
  statement_timeout: 10_000,
  // جلوگیری از باز ماندن تراکنش بیکار و مسدود کردن VACUUM یا قفل‌های ردیف
  idle_in_transaction_session_timeout: 30_000,
})

pool.on('error', (error) => {
  console.error('[db] خطای اتصال بیکار:', error.message)
})

// همیشه با پارامتر بایند ($1) صدا زده می‌شود؛ هیچ رشته‌ای داخل SQL الحاق نمی‌شود.
export function query(text, params) {
  return pool.query(text, params)
}

export async function withTransaction(handler, { connect = () => pool.connect() } = {}) {
  const client = await connect()
  // خطای release() (اتصال از قبل بسته/شکسته) نباید نتیجه یا خطای اصلی تراکنش را
  // پنهان کند؛ اتصال در هر دو مسیر آزاد می‌شود.
  const release = () => {
    try {
      client.release()
    } catch {
      // عمداً بلعیده می‌شود؛ pool خودش اتصال معیوب را کنار می‌گذارد.
    }
  }

  try {
    await client.query('BEGIN')
    const result = await handler(client)
    await client.query('COMMIT')
    release()
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    release()
    throw error
  }
}

export function closePool() {
  return pool.end()
}
