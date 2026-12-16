// حساب مدیر پنل: تنها حسابی که به پنل مدیریت دسترسی دارد.
//   node --env-file-if-exists=.env scripts/set-panel-admin.mjs <email> <password>
// حساب ساخته/به‌روزرسانی می‌شود و بقیه حساب‌ها (که می‌توانند وارد پنل شوند) حذف می‌شوند.
import { closePool, query } from '../src/db/pool.js'
import { loginThrottleKey } from '../src/lib/loginThrottle.js'
import { hashPassword } from '../src/lib/password.js'

const email = String(process.argv[2] ?? '').trim().toLowerCase()
const password = String(process.argv[3] ?? '')

if (!email || password.length < 8) {
  console.error('استفاده: node scripts/set-panel-admin.mjs <email> <password-with-8+-chars>')
  process.exitCode = 1
} else {
  const hash = await hashPassword(password)

  const { rows } = await query(
    `INSERT INTO users (email, display_name, password_hash, role, status, email_verified_at)
     VALUES ($1, $2, $3, 'admin', 'active', now())
     ON CONFLICT (email) DO UPDATE
       SET password_hash = EXCLUDED.password_hash,
           role = 'admin',
           status = 'active',
           email_verified_at = COALESCE(users.email_verified_at, now()),
           totp_secret = NULL,
           totp_enabled_at = NULL,
           totp_last_step = NULL,
           updated_at = now()
     RETURNING id, email, role`,
    [email, email.split('@')[0] || 'Admin', hash],
  )
  await query('DELETE FROM login_throttles WHERE email_hash = $1', [loginThrottleKey(email)])
  console.log(`حساب مدیر آماده شد: ${rows[0].email} (id=${rows[0].id}, role=${rows[0].role})`)

  const removed = await query('DELETE FROM users WHERE email <> $1 RETURNING email, role', [email])
  console.log(`حساب‌های حذف‌شده: ${removed.rowCount}`)
  for (const row of removed.rows) console.log(`  - ${row.email} (${row.role})`)

  const left = await query('SELECT id, email, role, status FROM users ORDER BY id')
  console.log('حساب‌های باقی‌مانده:', left.rows.map((r) => `${r.email} (${r.role})`).join(', ') || '—')
}

await closePool()
