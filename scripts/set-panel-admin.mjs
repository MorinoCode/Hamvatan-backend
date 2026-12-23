// حساب مدیر پنل: تنها حسابی که به پنل مدیریت دسترسی دارد.
//   PANEL_ADMIN_EMAIL=... PANEL_ADMIN_PASSWORD=... node --env-file-if-exists=.env scripts/set-panel-admin.mjs
// یا با پرچم‌های CLI (فقط ایمیل؛ رمز از stdin/env خوانده می‌شود تا در argv/تاریخچه لو نرود).
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { closePool, withTransaction } from '../src/db/pool.js'
import { loginThrottleKey } from '../src/lib/loginThrottle.js'
import { hashPassword } from '../src/lib/password.js'
import { revokeAllSessions } from '../src/lib/session.js'
import { normalizeEmail } from '../src/lib/sanitize.js'
import { passwordField } from '../src/lib/validation.js'

const email = normalizeEmail(process.env.PANEL_ADMIN_EMAIL ?? process.argv[2] ?? '')
let password = String(process.env.PANEL_ADMIN_PASSWORD ?? '')

if (!password && stdin.isTTY) {
  const rl = createInterface({ input: stdin, output: stdout })
  password = await rl.question('رمز عبور مدیر جدید: ')
  rl.close()
}

const passCheck = passwordField.safeParse(password)
if (!email || !passCheck.success) {
  console.error('استفاده: PANEL_ADMIN_EMAIL=... PANEL_ADMIN_PASSWORD=... node scripts/set-panel-admin.mjs')
  if (!passCheck.success) console.error(passCheck.error.issues[0]?.message)
  process.exitCode = 1
} else {
  const hash = await hashPassword(passCheck.data)

  const summary = await withTransaction(async (client) => {
    const runQuery = (text, params) => client.query(text, params)
    const { rows } = await runQuery(
      `INSERT INTO users (email, display_name, password_hash, role, status, email_verified_at)
       VALUES ($1, $2, $3, 'admin', 'active', now())
       ON CONFLICT (email) DO UPDATE
         SET password_hash = EXCLUDED.password_hash,
             role = 'admin',
             status = 'active',
             version = users.version + 1,
             email_verified_at = COALESCE(users.email_verified_at, now()),
             totp_secret = NULL,
             totp_enabled_at = NULL,
             totp_last_step = NULL,
             updated_at = now()
       RETURNING id, email, role`,
      [email, email.split('@')[0] || 'Admin', hash],
    )
    const admin = rows[0]
    await runQuery('DELETE FROM user_recovery_codes WHERE user_id = $1', [admin.id])
    await runQuery('DELETE FROM two_factor_challenges WHERE user_id = $1', [admin.id])
    await runQuery('DELETE FROM account_tokens WHERE user_id = $1', [admin.id])
    await revokeAllSessions(admin.id, { runQuery })
    await runQuery('DELETE FROM login_throttles WHERE email_hash = $1', [loginThrottleKey(email)])

    const demoted = await runQuery(
      `UPDATE users
          SET role = 'member',
              status = 'suspended',
              version = version + 1,
              updated_at = now()
        WHERE id <> $1
          AND (role IN ('admin', 'moderator') OR status = 'active')
        RETURNING id, email, role`,
      [admin.id],
    )
    for (const row of demoted.rows) {
      await revokeAllSessions(row.id, { runQuery })
      await runQuery('DELETE FROM two_factor_challenges WHERE user_id = $1', [row.id])
      await runQuery('DELETE FROM account_tokens WHERE user_id = $1', [row.id])
    }

    const left = await runQuery('SELECT id, email, role, status FROM users ORDER BY id')
    return { admin, demoted: demoted.rows, left: left.rows }
  })

  console.log(`حساب مدیر آماده شد: ${summary.admin.email} (id=${summary.admin.id}, role=${summary.admin.role})`)
  console.log(`حساب‌های مسدود/تنزل‌یافته: ${summary.demoted.length}`)
  for (const row of summary.demoted) console.log(`  - ${row.email} (${row.role})`)
  console.log('وضعیت حساب‌ها:', summary.left.map((r) => `${r.email} (${r.role}/${r.status})`).join(', ') || '—')
}

await closePool()
