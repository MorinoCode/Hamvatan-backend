import { registerAccountRoutes } from './auth/account.js'
import { registerOAuthRoutes } from './auth/oauth.js'
import { registerRecoveryRoutes } from './auth/recovery.js'
import { registerSessionRoutes } from './auth/session.js'
import { registerTwoFactorRoutes } from './auth/twoFactor.js'

/**
 * مسیرهای احراز هویت و حساب کاربری (`/api/auth/*`).
 * پیاده‌سازی دامنه‌ها در ماژول‌های `auth/{oauth,session,recovery,twoFactor,account}.js`.
 */
export async function authRoutes(app) {
  // هیچ پاسخ احراز هویتی نباید در مرورگر یا پروکسی کش شود.
  app.addHook('onSend', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
  })

  registerOAuthRoutes(app)
  registerSessionRoutes(app)
  registerRecoveryRoutes(app)
  registerTwoFactorRoutes(app)
  registerAccountRoutes(app)
}
