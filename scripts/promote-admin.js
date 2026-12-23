// دسترسی پنل مدیریت با نقش کاربر کنترل می‌شود. این اسکریپت نقش یک حساب
// موجود و تأییدشده را تغییر می‌دهد.
//
//   npm run admin:promote -- admin@example.com
//
// اگر بخواهید دسترسی را پس بگیرید:  -- member به جای admin
import { closePool, withTransaction } from '../src/db/pool.js'
import { revokeAllSessions } from '../src/lib/session.js'
import { normalizeEmail } from '../src/lib/sanitize.js'

const email = normalizeEmail(process.argv[2] ?? '')
const role = process.argv[3] ?? 'admin'

if (!email) {
  console.error('ایمیل حساب را بدهید: npm run admin:promote -- admin@example.com')
  process.exitCode = 1
} else if (!['admin', 'moderator', 'member'].includes(role)) {
  console.error('نقش باید یکی از admin | moderator | member باشد')
  process.exitCode = 1
} else {
  const result = await withTransaction(async (client) => {
    const runQuery = (text, params) => client.query(text, params)
    const { rows: existing } = await runQuery(
      `SELECT id, email, display_name, role, status, email_verified_at
         FROM users WHERE email = $1 FOR UPDATE`,
      [email],
    )
    const user = existing[0]
    if (!user) return { error: `حسابی با ایمیل ${email} پیدا نشد؛ اول از /signup ثبت‌نام کنید.` }
    if (user.status !== 'active') return { error: `حساب ${email} فعال نیست (${user.status}).` }
    if (role !== 'member' && !user.email_verified_at) {
      return { error: `ایمیل حساب ${email} هنوز تأیید نشده است.` }
    }

    const { rows } = await runQuery(
      `UPDATE users SET role = $2, version = version + 1, updated_at = now()
        WHERE id = $1
        RETURNING id, email, display_name, role`,
      [user.id, role],
    )
    await revokeAllSessions(user.id, { runQuery })
    await runQuery('DELETE FROM two_factor_challenges WHERE user_id = $1', [user.id])
    await runQuery('DELETE FROM account_tokens WHERE user_id = $1', [user.id])
    return { user: rows[0] }
  })

  if (result.error) {
    console.error(result.error)
    process.exitCode = 1
  } else {
    console.log(`نقش ${result.user.email} به «${result.user.role}» تغییر کرد و نشست‌های قبلی باطل شدند.`)
  }
}

await closePool()
