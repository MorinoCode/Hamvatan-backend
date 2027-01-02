import { z } from 'zod'
import { DISPLAY_NAME_PATTERN, EMAIL_PATTERN, normalizeEmail, sanitizeDisplayName } from './sanitize.js'

export const PASSWORD_MIN = 10
export const PASSWORD_MAX = 128

// لیست کوتاه رمزهای رایج؛ بدون وابستگی به سرویس بیرونی و بدون ذخیره رمز.
const COMMON_PASSWORDS = new Set([
  'password',
  'password1',
  'password123',
  'passw0rd',
  '1234567890',
  '123456789',
  'qwertyuiop',
  'qwerty123',
  'welcome123',
  'iloveyou1',
  'admin12345',
  'letmein123',
  'tillsamans',
  'tillsamans1',
  'hamvatan',
  'hamvatan.se',
])

/**
 * سیاست رمز: طول کافی + حرف + رقم + نبود فاصله‌ی ابتدا/انتها + نبود رمز رایج.
 * همین تابع در بک‌اند و (به‌صورت آینه) در فرانت‌اند استفاده می‌شود.
 */
export function validatePassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    return { ok: false, message: 'رمز عبور را وارد کنید' }
  }
  if (password.length < PASSWORD_MIN) {
    return { ok: false, message: `رمز عبور باید حداقل ${PASSWORD_MIN} نویسه باشد` }
  }
  if (password.length > PASSWORD_MAX) {
    return { ok: false, message: `رمز عبور نباید بیشتر از ${PASSWORD_MAX} نویسه باشد` }
  }
  if (password.trim() !== password) {
    return { ok: false, message: 'رمز عبور نباید با فاصله شروع یا تمام شود' }
  }
  if (!/\p{L}/u.test(password)) {
    return { ok: false, message: 'رمز عبور باید حداقل یک حرف داشته باشد' }
  }
  if (!/\d/.test(password)) {
    return { ok: false, message: 'رمز عبور باید حداقل یک رقم داشته باشد' }
  }
  if (COMMON_PASSWORDS.has(password.toLowerCase())) {
    return { ok: false, message: 'این رمز عبور بسیار رایج است؛ رمز دیگری انتخاب کنید' }
  }
  if (new Set(password).size < 4) {
    return { ok: false, message: 'رمز عبور تنوع کافی ندارد' }
  }
  return { ok: true }
}

export const emailField = z
  .string({ error: 'ایمیل را وارد کنید' })
  .transform(normalizeEmail)
  .refine((value) => value.length > 0, 'ایمیل را وارد کنید')
  .refine((value) => value.length <= 254, 'ایمیل طولانی‌تر از حد مجاز است')
  .refine((value) => EMAIL_PATTERN.test(value), 'ایمیل معتبر نیست')

export const passwordField = z
  .string({ error: 'رمز عبور را وارد کنید' })
  .max(PASSWORD_MAX + 1, `رمز عبور نباید بیشتر از ${PASSWORD_MAX} نویسه باشد`)
  .superRefine((value, ctx) => {
    const result = validatePassword(value)
    if (!result.ok) ctx.addIssue({ code: 'custom', message: result.message })
  })

export const signupSchema = z.object({
  displayName: z
    .string()
    .transform(sanitizeDisplayName)
    .refine((value) => value === '' || value.length >= 2, 'نام باید حداقل ۲ نویسه باشد')
    .refine((value) => value.length <= 60, 'نام نباید بیشتر از ۶۰ نویسه باشد')
    .refine((value) => value === '' || DISPLAY_NAME_PATTERN.test(value), 'نام شامل نویسه‌های غیرمجاز است')
    .optional(),
  email: emailField,
  password: passwordField,
})

// در ورود، سیاست رمز بررسی نمی‌شود (فقط خالی نبودن) تا پیام خطا اطلاعات اضافه ندهد.
export const loginSchema = z.object({
  email: emailField,
  password: z
    .string({ error: 'رمز عبور را وارد کنید' })
    .min(1, 'رمز عبور را وارد کنید')
    .max(PASSWORD_MAX + 1, 'رمز عبور طولانی‌تر از حد مجاز است'),
})
