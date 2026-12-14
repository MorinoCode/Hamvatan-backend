// دسترسی پنل مدیریت با نقش کاربر کنترل می‌شود. این اسکریپت نقش یک حساب
// موجود را به admin تغییر می‌دهد (حساب باید از قبل با فرم ثبت‌نام ساخته شود).
//
//   npm run admin:promote -- admin@example.com
//
// اگر بخواهید دسترسی را پس بگیرید:  -- member به جای admin
import { closePool, query } from '../src/db/pool.js'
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
  const { rows } = await query(
    'UPDATE users SET role = $2, updated_at = now() WHERE email = $1 RETURNING id, email, display_name, role',
    [email, role],
  )

  if (!rows[0]) {
    console.error(`حسابی با ایمیل ${email} پیدا نشد؛ اول از /signup ثبت‌نام کنید.`)
    process.exitCode = 1
  } else {
    console.log(`نقش ${rows[0].email} به «${rows[0].role}» تغییر کرد.`)
  }
}

await closePool()
