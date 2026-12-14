// حساب‌های موقت آزمون UI. هارنس مرورگر برای آزمون ورود و مرز نقش‌ها به یک
// admin و یک moderator نیاز دارد؛ هیچ رمز مشترکی در کد یا seed نیست.
//
//   node --env-file-if-exists=.env scripts/ui-user.js ensure <email> <password> <role>
//   node --env-file-if-exists=.env scripts/ui-user.js remove <email>
//
// این اسکریپت فقط برای دیتابیس توسعه/آزمون است؛ هارنس بعد از اجرا حساب‌ها را
// حذف می‌کند (حذف کاربر نشست‌هایش را هم با CASCADE پاک می‌کند).

import { hashPassword } from '../src/lib/password.js'
import { normalizeEmail } from '../src/lib/sanitize.js'
import { closePool, query } from '../src/db/pool.js'

const [command, rawEmail, password, role = 'admin'] = process.argv.slice(2)
const email = normalizeEmail(rawEmail ?? '')

async function ensure() {
  if (!email || !password) {
    throw new Error('استفاده: ui-user.js ensure <email> <password> <admin|moderator>')
  }
  if (!['admin', 'moderator'].includes(role)) {
    throw new Error('نقش باید admin یا moderator باشد')
  }

  const passwordHash = await hashPassword(password)
  const displayName = role === 'admin' ? 'UI Admin' : 'UI Moderator'
  const { rows } = await query(
    `INSERT INTO users (email, display_name, password_hash, role, email_verified_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (email) DO UPDATE
       SET password_hash = EXCLUDED.password_hash,
           role = EXCLUDED.role,
           status = 'active',
           failed_login_attempts = 0,
           locked_until = NULL,
           updated_at = now()
     RETURNING id, email, role`,
    [email, displayName, passwordHash, role],
  )
  console.log(`✓ حساب آزمون ${rows[0].role} آماده شد: ${rows[0].email}`)
}

async function remove() {
  if (!email) throw new Error('استفاده: ui-user.js remove <email>')
  const { rowCount } = await query('DELETE FROM users WHERE email = $1', [email])
  console.log(rowCount ? `✓ حساب آزمون حذف شد: ${email}` : `• حسابی برای حذف نبود: ${email}`)
}

try {
  if (command === 'ensure') await ensure()
  else if (command === 'remove') await remove()
  else throw new Error('دستور باید ensure یا remove باشد')
} catch (error) {
  console.error(`✗ ${error.message}`)
  process.exitCode = 1
} finally {
  await closePool()
}
