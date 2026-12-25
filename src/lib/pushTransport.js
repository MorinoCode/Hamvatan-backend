import dns from 'node:dns'
import https from 'node:https'
import { isIP } from 'node:net'
import * as webpush from 'web-push'
import { cert, getApps, initializeApp } from 'firebase-admin/app'
import { getMessaging } from 'firebase-admin/messaging'
import { config } from '../config.js'
import { isPublicAddress } from './ingestImage.js'

const PERMANENT_FCM_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/mismatched-credential',
])

const ANDROID_CHANNELS = {
  news: 'hamvatan_news',
  job: 'hamvatan_jobs',
  classified: 'hamvatan_classifieds',
  all: 'hamvatan_news',
}

/**
 * تشخیص خطای دائمی توکن/اشتراک تا دستگاه‌های حذف‌شده یا لغوشده غیرفعال شوند.
 */
export function isPermanentPushError(error) {
  if (!error) return false
  const status = Number(error.statusCode ?? error.status)
  if (status === 404 || status === 410) return true
  const code = String(error.code ?? error?.errorInfo?.code ?? '')
  return PERMANENT_FCM_CODES.has(code)
}

function parseServiceAccount(raw) {
  if (!raw) return null
  const text = raw.trim().startsWith('{')
    ? raw.trim()
    : Buffer.from(raw.trim(), 'base64').toString('utf8')
  const parsed = JSON.parse(text)
  if (!parsed?.project_id || !parsed?.private_key || !parsed?.client_email) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON فاقد project_id، client_email یا private_key است.')
  }
  return parsed
}

function createFcmClient(serviceAccountJson) {
  const serviceAccount = parseServiceAccount(serviceAccountJson)
  if (!serviceAccount) return null
  const appName = `hamvatan-push-${serviceAccount.project_id}`
  const existing = getApps().find((app) => app.name === appName)
  const app = existing ?? initializeApp({ credential: cert(serviceAccount) }, appName)
  return getMessaging(app)
}

const TRUSTED_WEB_PUSH_SUFFIXES = [
  'fcm.googleapis.com',
  '.push.apple.com',
  'updates.push.services.mozilla.com',
  '.notify.windows.com',
  '.push.samsungosp.com',
]

export function isAllowedWebPushEndpoint(rawUrl, { isProduction = config.isProduction } = {}) {
  let url
  try {
    url = new URL(String(rawUrl ?? ''))
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false
  if (url.port && url.port !== '443') return false

  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return false
  }
  if (isIP(host)) return false

  if (isProduction) {
    return TRUSTED_WEB_PUSH_SUFFIXES.some((suffix) =>
      suffix.startsWith('.') ? host.endsWith(suffix) : host === suffix,
    )
  }
  return true
}

function guardedPublicLookup(hostname, options, callback) {
  const allRequested = Boolean(options?.all)
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) {
      callback(err)
      return
    }
    const list = Array.isArray(addresses) ? addresses : []
    if (!list.length || list.some((entry) => !isPublicAddress(entry.address))) {
      callback(new Error('web_push_private_address'))
      return
    }
    if (allRequested) callback(null, list)
    else callback(null, list[0].address, list[0].family)
  })
}

function sendBoundedHttpsRequest({ endpoint, headers, method, body }, { timeoutMs = 5000, maxResponseBytes = 16_384 } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(endpoint)
    let settled = false
    let req
    const fail = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    }
    const timer = setTimeout(() => {
      const err = new Error('web_push_timeout')
      req?.destroy(err)
      fail(err)
    }, timeoutMs)

    req = https.request(
      {
        hostname: target.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, ''),
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        timeout: timeoutMs,
        lookup: guardedPublicLookup,
      },
      (res) => {
        const chunks = []
        let size = 0
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > maxResponseBytes) {
            res.destroy()
            fail(new Error('web_push_response_too_large'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve()
            return
          }
          const err = new Error(`Received unexpected response code ${res.statusCode}`)
          err.statusCode = res.statusCode
          reject(err)
        })
        res.on('error', fail)
      },
    )
    req.on('timeout', () => req.destroy(new Error('web_push_timeout')))
    req.on('error', fail)
    if (body) req.write(body)
    req.end()
  })
}

async function sendWebPushBounded(webPushClient, subscription, payload) {
  if (!isAllowedWebPushEndpoint(subscription?.endpoint)) {
    const err = new Error('invalid_push_endpoint')
    err.statusCode = 410
    throw err
  }
  if (typeof webPushClient?.generateRequestDetails === 'function') {
    const details = webPushClient.generateRequestDetails(subscription, payload, { TTL: 86_400 })
    await sendBoundedHttpsRequest(details, { timeoutMs: 5000, maxResponseBytes: 16_384 })
    return
  }
  let timeoutId
  try {
    await Promise.race([
      webPushClient.sendNotification(subscription, payload, { TTL: 86_400, timeout: 5000 }),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('web_push_timeout')), 10_000)
      }),
    ])
  } finally {
    clearTimeout(timeoutId)
  }
}

function toAbsoluteImageUrl(imageUrl) {
  if (!imageUrl || typeof imageUrl !== 'string') return undefined
  if (/^https:\/\//i.test(imageUrl)) return imageUrl
  if (/^\/(?!\/)/.test(imageUrl)) return `${config.appOrigin}${imageUrl}`
  return undefined
}

/**
 * ساخت لایهٔ ارسال دوگانه (Web Push VAPID + Firebase FCM).
 * در نبود کلیدها حالت dry-run فعال می‌شود تا محیط توسعه بدون خطا کار کند.
 */
export function createPushTransport(
  pushCfg = config.push,
  { logger = console, webPushClient = webpush, fcmClient } = {},
) {
  const webEnabled = Boolean(pushCfg?.vapidPublicKey && pushCfg?.vapidPrivateKey)
  if (webEnabled && typeof webPushClient?.setVapidDetails === 'function') {
    webPushClient.setVapidDetails(
      pushCfg.vapidSubject || 'mailto:noreply@hamvatan.se',
      pushCfg.vapidPublicKey,
      pushCfg.vapidPrivateKey,
    )
  }

  let resolvedFcm = fcmClient ?? null
  if (!resolvedFcm && pushCfg?.firebaseServiceAccountJson) {
    try {
      resolvedFcm = createFcmClient(pushCfg.firebaseServiceAccountJson)
    } catch (error) {
      logger.error?.({ err: error }, 'پیکربندی Firebase Service Account نامعتبر است')
    }
  }
  const mobileEnabled = Boolean(resolvedFcm)
  const mode = webEnabled || mobileEnabled ? 'live' : 'dry-run'

  async function sendBatch(deliveries, message) {
    const sentIds = []
    const failedIds = []
    const deactivatedIds = []
    let lastError = null

    if (!deliveries.length) {
      return { sentIds, failedIds, deactivatedIds, lastError, dryRun: mode === 'dry-run' }
    }

    if (mode === 'dry-run') {
      logger.info?.(
        { channel: message.channel, count: deliveries.length, targetUrl: message.targetUrl },
        'ارسال پوش در حالت dry-run (کلید VAPID/Firebase تنظیم نشده است)',
      )
      return {
        sentIds: deliveries.map((d) => d.id),
        failedIds,
        deactivatedIds,
        lastError: null,
        dryRun: true,
      }
    }

    const webDeliveries = deliveries.filter((d) => d.platform === 'web' && d.webSubscription)
    const mobileDeliveries = deliveries.filter((d) => d.platform === 'ios' || d.platform === 'android')

    if (webDeliveries.length && webEnabled) {
      const payload = JSON.stringify({
        title: message.title,
        body: message.body,
        url: message.targetUrl,
        channel: message.channel,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        image: toAbsoluteImageUrl(message.imageUrl),
        tag: `${message.channel}:${message.entityType ?? 'notice'}:${message.entityId ?? '0'}`,
      })

      const results = await Promise.allSettled(
        webDeliveries.map((d) => sendWebPushBounded(webPushClient, d.webSubscription, payload)),
      )
      results.forEach((result, index) => {
        const sub = webDeliveries[index]
        if (result.status === 'fulfilled') {
          sentIds.push(sub.id)
        } else if (isPermanentPushError(result.reason)) {
          deactivatedIds.push(sub.id)
          lastError = String(result.reason?.message ?? 'web_push_gone').slice(0, 200)
        } else {
          failedIds.push(sub.id)
          lastError = String(result.reason?.message ?? 'web_push_failed').slice(0, 200)
        }
      })
    }

    if (mobileDeliveries.length && mobileEnabled) {
      const imageUrl = toAbsoluteImageUrl(message.imageUrl)
      const channelId = ANDROID_CHANNELS[message.channel] ?? ANDROID_CHANNELS.news
      // سقف رسمی FCM multicast برابر ۵۰۰ توکن در هر فراخوانی است.
      for (let i = 0; i < mobileDeliveries.length; i += 500) {
        const chunk = mobileDeliveries.slice(i, i + 500)
        try {
          const response = await resolvedFcm.sendEachForMulticast({
            tokens: chunk.map((d) => d.deviceToken),
            notification: {
              title: message.title,
              body: message.body,
              ...(imageUrl ? { imageUrl } : {}),
            },
            data: {
              url: String(message.targetUrl),
              channel: String(message.channel),
              entityType: String(message.entityType ?? ''),
              entityId: message.entityId ? String(message.entityId) : '',
            },
            android: {
              priority: 'high',
              notification: {
                channelId,
                sound: 'default',
              },
            },
            apns: {
              payload: {
                aps: {
                  sound: 'default',
                },
              },
            },
          })

          response.responses.forEach((item, idx) => {
            const sub = chunk[idx]
            if (item.success) {
              sentIds.push(sub.id)
            } else if (isPermanentPushError(item.error)) {
              deactivatedIds.push(sub.id)
              lastError = String(item.error?.message ?? item.error?.code ?? 'fcm_invalid_token').slice(0, 200)
            } else {
              failedIds.push(sub.id)
              lastError = String(item.error?.message ?? item.error?.code ?? 'fcm_send_failed').slice(0, 200)
            }
          })
        } catch (error) {
          for (const sub of chunk) failedIds.push(sub.id)
          lastError = String(error?.message ?? 'fcm_batch_failed').slice(0, 200)
        }
      }
    }

    return { sentIds, failedIds, deactivatedIds, lastError, dryRun: false }
  }

  return {
    mode,
    webEnabled,
    mobileEnabled,
    enabledPlatforms() {
      if (mode === 'dry-run') return ['web', 'android', 'ios']
      return [
        ...(webEnabled ? ['web'] : []),
        ...(mobileEnabled ? ['android', 'ios'] : []),
      ]
    },
    sendBatch,
  }
}
