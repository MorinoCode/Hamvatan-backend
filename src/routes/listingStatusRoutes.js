import { z } from 'zod'
import { query } from '../db/pool.js'
import { config } from '../config.js'
import { HttpError } from '../lib/httpError.js'
import { parseBody } from '../lib/queryParams.js'
import { ipRateLimitKey } from '../lib/rateLimitKey.js'
import {
  closeManagedListing,
  editManagedListing,
  exchangeEmailManageToken,
  invalidToken,
  loadManagedRow,
  managedListingResponse,
  renewManagedListing,
  rotateManagementToken,
} from '../lib/listingManagement.js'
import { assertEmailLinkEnabled, generateEmailManageToken } from '../lib/manageToken.js'
import { LISTING_TOKEN_PATTERN } from '../lib/listingSubmission.js'

/**
 * مسیرهای مشترک پیگیری و مدیریت آگهی با توکن (`/status/:token*`) برای
 * آگهی‌های کاری (`job`) و متفرقه (`classified`).
 */
export function registerListingStatusRoutes(app, kind) {
  const statusRateConfig = {
    config: { rateLimit: { ...config.adRequests.statusRateLimit, keyGenerator: ipRateLimitKey } },
  }

  app.get('/status/:token', statusRateConfig, async (request, reply) => {
    const token = String(request.params.token)
    if (!LISTING_TOKEN_PATTERN.test(token)) {
      throw new HttpError(404, 'این آگهی پیدا نشد', { code: 'not_found' })
    }
    reply.header('Cache-Control', 'no-store')
    return managedListingResponse(await loadManagedRow(kind, token), kind)
  })

  app.patch('/status/:token', statusRateConfig, async (request, reply) => {
    const token = String(request.params.token)
    if (!LISTING_TOKEN_PATTERN.test(token)) throw invalidToken()
    reply.header('Cache-Control', 'no-store')
    return editManagedListing(kind, token, request.body)
  })

  app.post('/status/:token/renew', statusRateConfig, async (request, reply) => {
    const token = String(request.params.token)
    if (!LISTING_TOKEN_PATTERN.test(token)) throw invalidToken()
    reply.header('Cache-Control', 'no-store')
    return renewManagedListing(kind, token)
  })

  app.post('/status/:token/close', statusRateConfig, async (request, reply) => {
    const token = String(request.params.token)
    if (!LISTING_TOKEN_PATTERN.test(token)) throw invalidToken()
    reply.header('Cache-Control', 'no-store')
    return closeManagedListing(kind, token)
  })

  app.post('/status/:token/rotate', statusRateConfig, async (request, reply) => {
    const token = String(request.params.token)
    if (!LISTING_TOKEN_PATTERN.test(token)) throw invalidToken()
    reply.header('Cache-Control', 'no-store')
    return rotateManagementToken(kind, token)
  })

  const emailLinkRateConfig = {
    config: { rateLimit: { max: 3, timeWindow: '15 minutes', keyGenerator: ipRateLimitKey } },
  }

  app.post('/status/:token/email-link', emailLinkRateConfig, async (request, reply) => {
    const token = String(request.params.token)
    assertEmailLinkEnabled()
    if (!LISTING_TOKEN_PATTERN.test(token)) throw invalidToken()
    reply.header('Cache-Control', 'no-store')

    const row = await loadManagedRow(kind, token)
    if (!row.contact_email) {
      throw new HttpError(400, 'این آگهی ایمیل تماس ندارد.', { code: 'no_contact_email' })
    }

    const emailToken = generateEmailManageToken(String(row.id), kind, row.contact_email)
    const manageUrl = `${config.appOrigin}/post-ad/status/${kind}/${emailToken}`

    await query(
      `INSERT INTO notification_outbox (recipient, template, payload)
       VALUES ($1, $2, $3::jsonb)`,
      [row.contact_email, 'manage_link', JSON.stringify({ manageUrl, expiresIn: '1 hour' })],
    )

    return { ok: true, message: 'لینک مدیریت به ایمیل تماس ارسال شد.' }
  })

  app.post('/status/email-token/exchange', statusRateConfig, async (request, reply) => {
    assertEmailLinkEnabled()
    const data = parseBody(z.object({ emailToken: z.string().min(10).max(1000) }), request.body)
    reply.header('Cache-Control', 'no-store')
    return exchangeEmailManageToken(kind, data.emailToken)
  })
}
