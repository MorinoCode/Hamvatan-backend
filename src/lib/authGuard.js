import { config } from '../config.js'
import { SAFE_METHODS, csrfTokenIsValid, isBrowserRequest } from './csrf.js'
import { HttpError } from './httpError.js'

/**
 * گارد ورود برای مسیرهای کاربر عادی (ثبت آگهی، مدیریت آگهی‌های من، آپلود تصویر آگهی).
 * در درخواست‌های تغییردهندهٔ مرورگر، توکن CSRF متصل به نشست هم بررسی می‌شود.
 */
export function requireAuth() {
  return async function authGuard(request) {
    if (!request.authUser) {
      throw new HttpError(401, 'برای این کار باید وارد حساب کاربری شوید', { code: 'unauthorized' })
    }
    if (!SAFE_METHODS.has(request.method) && isBrowserRequest(request) && !csrfTokenIsValid(request)) {
      throw new HttpError(403, 'نشانهٔ امنیتی (CSRF) نامعتبر است؛ صفحه را تازه کنید', {
        code: 'csrf_token_invalid',
      })
    }
  }
}

// دسترسی پنل مدیریت با نقش کاربر کنترل می‌شود، نه با یک رمز/مسیر مخفی.
// این گارد روی همه مسیرهای /api/admin اجرا می‌شود تا حتی با حدس زدن مسیر
// هم بدون نشست معتبر و نقش admin پاسخی برگردانده نشود.

const PRIVILEGED_ROLES = new Set(['admin', 'moderator'])

/**
 * نقش‌های مدیریتی در production فقط با ورود دومرحله‌ای فعال قابل استفاده‌اند؛
 * در غیر این صورت با یک رمز لو رفته می‌توان کل پنل را کنترل کرد.
 * مسیرهای ثبت 2FA (`/api/auth/2fa/*`) پشت این گارد نیستند، پس کاربر می‌تواند
 * وارد شود، 2FA را فعال کند و بعد پنل باز شود.
 */
export function requireRole(...roles) {
  const allowed = new Set(roles)

  return async function roleGuard(request) {
    if (!request.authUser) {
      throw new HttpError(401, 'برای دسترسی به این بخش باید وارد شوید', { code: 'unauthorized' })
    }
    if (!allowed.has(request.authUser.role)) {
      throw new HttpError(403, 'این حساب دسترسی مدیریت ندارد', { code: 'forbidden' })
    }
    // اجبار 2FA باید بر اساس نقش واقعی کاربر بررسی شود نه نقش‌های مجاز مسیر،
    // تا نقش finance به‌خاطر حضور در کنار admin/moderator روی /api/admin/* قفل نشود.
    if (
      config.auth.requirePrivilegedTwoFactor &&
      PRIVILEGED_ROLES.has(request.authUser.role) &&
      !request.authUser.twoFactorEnabled
    ) {
      throw new HttpError(403, 'برای دسترسی به پنل مدیریت باید ورود دومرحله‌ای را فعال کنید', {
        code: 'two_factor_enrollment_required',
      })
    }
  }
}

/**
 * تأیید مجدد هویت برای عملیات حساس (تغییر نقش/وضعیت، خروجی انبوه). نشست
 * طولانی‌عمر کافی نیست؛ پنجره‌ی تأیید کوتاه است و از `POST /api/auth/step-up`
 * ساخته می‌شود.
 */
export function requireStepUp() {
  return async function stepUpGuard(request) {
    if (!request.authUser) {
      throw new HttpError(401, 'برای این کار باید وارد شوید', { code: 'unauthorized' })
    }

    const until = request.authUser.stepUpUntil ? new Date(request.authUser.stepUpUntil).getTime() : 0
    if (!(until > Date.now())) {
      throw new HttpError(403, 'برای این عملیات باید هویت خود را دوباره تأیید کنید', {
        code: 'step_up_required',
      })
    }
  }
}
