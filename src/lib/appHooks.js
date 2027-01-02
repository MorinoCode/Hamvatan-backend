import { HttpError } from './httpError.js'
import { isOriginAllowed } from './origin.js'
import {
  CSRF_COOKIE,
  createCsrfToken,
  csrfCookieOptions,
  csrfTokenIsValid,
  isBoundCsrfToken,
  isCrossSiteRequest,
} from './csrf.js'
import { maskRequestUrl, redactSecrets } from './secrets.js'
import { attachSession } from './session.js'
import { evaluateAppVersion, getAppConfig } from './appVersion.js'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const PUBLIC_MEDIA_PREFIX = /^\/api\/media\/(?:news|businesses|classifieds|ads)\//
const VERSION_GATE_EXEMPT = [
  '/api/app-config',
  '/api/health',
  '/api/metrics',
  '/api/media/',
  '/api/admin/',
]

/** serializerهای لاگ جدا شده‌اند تا بدون ساختن نمونهٔ لاگ‌دار هم قابل تست باشند. */
export function logSerializers() {
  return {
    req(request) {
      return {
        method: request.method,
        url: maskRequestUrl(request.url),
        host: request.host,
        remoteAddress: request.ip,
      }
    },
    err(error) {
      return {
        type: error.name,
        message: redactSecrets(error.message),
        stack: redactSecrets(error.stack ?? ''),
      }
    },
  }
}

/**
 * پاک‌سازی/کنترل بایت NUL (`\u0000`) با عمق محدود:
 * - کلیدهای آبجکت دارای `\0` نامعتبرند و با ۴۰۰ رد می‌شوند.
 * - رشته‌های داخل query/body به‌طور سراسری از `\0` پاک می‌شوند تا هرگز خطای
 *   PostgreSQL UTF-8 (`22021`) ایجاد نکنند.
 */
export function sanitizeNulBytes(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return { value, invalidKey: false }
  if (typeof value === 'string') {
    return { value: value.includes('\0') ? value.replaceAll('\0', '') : value, invalidKey: false }
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length && i < 200; i += 1) {
      const cleaned = sanitizeNulBytes(value[i], depth + 1)
      if (cleaned.invalidKey) return { value, invalidKey: true }
      value[i] = cleaned.value
    }
    return { value, invalidKey: false }
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value)
    for (let i = 0; i < keys.length && i < 200; i += 1) {
      const key = keys[i]
      if (key.includes('\0')) return { value, invalidKey: true }
      const cleaned = sanitizeNulBytes(value[key], depth + 1)
      if (cleaned.invalidKey) return { value, invalidKey: true }
      value[key] = cleaned.value
    }
  }
  return { value, invalidKey: false }
}

export function registerSecurityHooks(app) {
  // لایه دوم/سوم ضد CSRF: بررسی Sec-Fetch-Site، Origin و Referer برای روش‌های تغییردهنده.
  app.addHook('onRequest', async (request) => {
    if (SAFE_METHODS.has(request.method)) return
    if (isCrossSiteRequest(request.headers['sec-fetch-site'])) {
      throw new HttpError(403, 'درخواست از سایت دیگر مجاز نیست', { code: 'cross_site_blocked' })
    }
    if (!isOriginAllowed(request.headers.origin)) {
      throw new HttpError(403, 'مبدأ درخواست مجاز نیست', { code: 'origin_not_allowed' })
    }
    if (!request.headers.origin && request.headers.referer) {
      let refOrigin = ''
      try {
        refOrigin = new URL(request.headers.referer).origin
      } catch {
        throw new HttpError(403, 'مبدأ درخواست مجاز نیست', { code: 'origin_not_allowed' })
      }
      if (!isOriginAllowed(refOrigin)) {
        throw new HttpError(403, 'مبدأ درخواست مجاز نیست', { code: 'origin_not_allowed' })
      }
    }
  })

  app.addHook('preValidation', async (request) => {
    const rawUrl = String(request.url ?? '')
    if (rawUrl.includes('\0') || /%00/i.test(rawUrl)) {
      throw new HttpError(400, 'ورودی شامل نویسهٔ نامعتبر است', { code: 'bad_request' })
    }
    if (request.params && Object.values(request.params).some((v) => typeof v === 'string' && v.includes('\0'))) {
      throw new HttpError(400, 'ورودی شامل نویسهٔ نامعتبر است', { code: 'bad_request' })
    }
    if (request.query && sanitizeNulBytes(request.query).invalidKey) {
      throw new HttpError(400, 'ورودی شامل نویسهٔ نامعتبر است', { code: 'bad_request' })
    }
    if (request.body && typeof request.body === 'object' && sanitizeNulBytes(request.body).invalidKey) {
      throw new HttpError(400, 'ورودی شامل نویسهٔ نامعتبر است', { code: 'bad_request' })
    }
  })

  // شناسه کاربر از کوکی HttpOnly خوانده می‌شود (هیچ توکنی در localStorage نیست).
  app.decorateRequest('authUser', null)
  app.decorateRequest('sessionTokenHash', null)
  app.addHook('onRequest', async (request, reply) => {
    const cleanPath = request.url.split('?')[0]
    if (cleanPath === '/api/health/live') {
      if (request.headers.cookie) {
        await attachSession(request, reply).catch(() => {})
      }
      return
    }

    await attachSession(request, reply)

    if (!SAFE_METHODS.has(request.method) && request.sessionTokenHash) {
      const contentType = String(request.headers['content-type'] ?? '').toLowerCase()
      const isSimpleForm =
        contentType.startsWith('application/x-www-form-urlencoded') ||
        contentType.startsWith('text/plain') ||
        contentType.startsWith('multipart/form-data')
      if (isSimpleForm && !csrfTokenIsValid(request)) {
        throw new HttpError(403, 'نشانهٔ امنیتی (CSRF) نامعتبر است؛ صفحه را تازه کنید', {
          code: 'csrf_token_invalid',
        })
      }
    }

    // توکن double-submit: کوکی خواندنی برای پنل؛ روی /auth/me در صورت نبود یا ناهماهنگی صادر می‌شود.
    if (cleanPath.endsWith('/auth/me')) {
      const existingCsrf = request.cookies?.[CSRF_COOKIE]
      const needsIssue =
        !existingCsrf ||
        (request.sessionTokenHash && !isBoundCsrfToken(existingCsrf, request.sessionTokenHash))
      if (needsIssue) {
        reply.setCookie(CSRF_COOKIE, createCsrfToken(request.sessionTokenHash), csrfCookieOptions())
      }
    }
  })
}

export function registerMobileVersionGate(api) {
  api.addHook('preHandler', async (request) => {
    const rawPlatform = String(request.headers['x-app-platform'] ?? '').trim().toLowerCase()
    if (rawPlatform !== 'ios' && rawPlatform !== 'android') return
    const cleanPath = String(request.url ?? '').split('?')[0]
    if (VERSION_GATE_EXEMPT.some((prefix) => cleanPath.startsWith(prefix))) return

    const clientVersion = String(request.headers['x-app-version'] ?? '').trim() || undefined
    const appCfg = await getAppConfig(rawPlatform)
    const status = evaluateAppVersion(appCfg, clientVersion, { requireVersion: true })
    if (status === 'maintenance') {
      throw new HttpError(
        503,
        appCfg.maintenanceMessage || 'اپلیکیشن موقتاً در حال به‌روزرسانی است؛ کمی بعد تلاش کنید.',
        { code: 'maintenance', details: { platform: rawPlatform } },
      )
    }
    if (status === 'force') {
      throw new HttpError(
        426,
        appCfg.updateMessage || 'برای ادامهٔ استفاده از هم‌وطن، لطفاً اپلیکیشن را به‌روزرسانی کنید.',
        {
          code: 'upgrade_required',
          details: {
            platform: rawPlatform,
            minSupportedVersion: appCfg.minSupportedVersion,
            latestVersion: appCfg.latestVersion,
            storeUrl: appCfg.storeUrl,
          },
        },
      )
    }
  })
}

export function registerApiRobotsHook(api) {
  api.addHook('onSend', async (request, reply, payload) => {
    if (!PUBLIC_MEDIA_PREFIX.test(request.url)) {
      reply.header('X-Robots-Tag', 'noindex, nofollow')
    }
    return payload
  })
}
