import { HttpError } from '../lib/httpError.js'
import { requireRole } from '../lib/authGuard.js'
import { SAFE_METHODS, csrfTokenIsValid, isBrowserRequest } from '../lib/csrf.js'
import { assertAdminScope } from '../lib/adminPolicy.js'
import { newsReviewRoutes } from './adminNewsReview.js'
import { registerAdminDashboardRoutes } from './admin/dashboard.js'
import { registerAdminAdsRoutes } from './admin/ads.js'
import { registerAdminCampaignRoutes } from './admin/campaigns.js'
import { registerAdminAdRequestRoutes } from './admin/adRequests.js'
import { registerAdminModerationRoutes } from './admin/moderation.js'
import { registerAdminBusinessRoutes } from './admin/businesses.js'
import {
  assertNewsImageAlt,
  assertNewsPublishable,
  loadNews,
  loadNewsRow,
  registerAdminNewsRoutes,
} from './admin/news.js'
import { registerAdminJobRoutes } from './admin/jobs.js'
import { registerAdminClassifiedRoutes } from './admin/classifieds.js'
import { registerAdminOpsRoutes } from './admin/ops.js'

/**
 * پنل مدیریت (/api/admin/*).
 * پیاده‌سازی دامنه‌ها در ماژول‌های routes/admin/{shared,dashboard,ads,campaigns,adRequests,moderation,businesses,news,jobs,classifieds,ops}.js.
 */
export async function adminRoutes(app) {
  app.addHook('onSend', async (_request, reply) => {
    // داده مدیریتی هرگز نباید در مرورگر/پروکسی کش شود.
    reply.header('Cache-Control', 'no-store')
  })

  // توکن double-submit: مرورگر کوکی خواندنی را می‌فرستد و پنل همان مقدار را در
  // هدر می‌گذارد؛ درخواست بدون هدر (یا با هدر ناهمخوان) رد می‌شود.
  app.addHook('preHandler', async (request) => {
    if (SAFE_METHODS.has(request.method)) return
    if (!isBrowserRequest(request)) return
    if (!csrfTokenIsValid(request)) {
      throw new HttpError(403, 'توکن ضد CSRF نامعتبر است؛ صفحه را دوباره بارگذاری کنید', {
        code: 'csrf_token_invalid',
      })
    }
  })

  app.addHook('preHandler', requireRole('admin', 'moderator', 'finance'))
  app.addHook('preHandler', async (request) => assertAdminScope(request))

  await newsReviewRoutes(app, { loadNews, loadNewsRow, assertNewsPublishable, assertNewsImageAlt })

  registerAdminDashboardRoutes(app)
  registerAdminAdsRoutes(app)
  registerAdminCampaignRoutes(app)
  registerAdminAdRequestRoutes(app)
  registerAdminModerationRoutes(app)
  registerAdminBusinessRoutes(app)
  registerAdminNewsRoutes(app)
  registerAdminJobRoutes(app)
  registerAdminClassifiedRoutes(app)
  registerAdminOpsRoutes(app)
}
