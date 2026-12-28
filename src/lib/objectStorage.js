import { createHash, createHmac } from 'node:crypto'
import { config } from '../config.js'

// آپلود فایل در فضای ذخیره‌سازی سازگار با S3 (Cloudflare R2، Backblaze B2،
// AWS S3، ...). فقط PutObject لازم است، پس به‌جای SDK چندمگابایتی، امضای
// AWS Signature V4 همین‌جا ساخته می‌شود (مسیر path-style: /<bucket>/<key>).

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex')
const hmac = (key, data) => createHmac('sha256', key).update(data).digest()

/** هر بخش مسیر طبق قاعدهٔ S3 کدگذاری می‌شود؛ خود `/` دست نمی‌خورد. */
function encodeKeyPath(key) {
  return key
    .split('/')
    .map((part) =>
      encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join('/')
}

export function objectStorageConfigured(settings = config.objectStorage) {
  return Boolean(
    settings.endpoint &&
      settings.bucket &&
      settings.accessKeyId &&
      settings.secretAccessKey &&
      settings.publicBaseUrl,
  )
}

/**
 * درخواست امضاشدهٔ PutObject را می‌سازد (بدون ارسال)؛ جدا شده تا امضا قابل تست باشد.
 * @returns {{ url: string, headers: Record<string, string> }}
 */
export function signPutObject({ key, body, contentType, settings = config.objectStorage, now = new Date() }) {
  const endpoint = new URL(settings.endpoint)
  const canonicalUri = `${endpoint.pathname.replace(/\/+$/, '')}/${encodeURIComponent(settings.bucket)}/${encodeKeyPath(key)}`
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = sha256Hex(body)

  // cache-control امضا نمی‌شود (مثل SDK رسمی)؛ فقط همراه درخواست می‌رود.
  const headers = {
    'content-type': contentType,
    host: endpoint.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  }
  const signedHeaderNames = Object.keys(headers).sort()
  const canonicalHeaders = signedHeaderNames.map((name) => `${name}:${headers[name]}\n`).join('')
  const signedHeaders = signedHeaderNames.join(';')

  const canonicalRequest = ['PUT', canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const scope = `${dateStamp}/${settings.region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')

  const kDate = hmac(`AWS4${settings.secretAccessKey}`, dateStamp)
  const kRegion = hmac(kDate, settings.region)
  const kService = hmac(kRegion, 's3')
  const kSigning = hmac(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  const { host: _host, ...sendHeaders } = headers
  return {
    url: `${endpoint.origin}${canonicalUri}`,
    headers: {
      ...sendHeaders,
      'cache-control': 'public, max-age=31536000, immutable',
      authorization: `AWS4-HMAC-SHA256 Credential=${settings.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  }
}

/**
 * فایل را آپلود می‌کند و نشانی عمومی آن را برمی‌گرداند.
 * @param {{ key: string, body: Buffer, contentType: string }} input
 */
export async function putPublicObject({ key, body, contentType, settings = config.objectStorage, fetchImpl = fetch }) {
  const { url, headers } = signPutObject({ key, body, contentType, settings })
  const response = await fetchImpl(url, {
    method: 'PUT',
    headers,
    body,
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`object storage PUT failed: ${response.status} ${detail.slice(0, 200)}`)
  }
  return `${settings.publicBaseUrl}/${encodeKeyPath(key)}`
}

/**
 * درخواست امضاشدهٔ DeleteObject را می‌سازد (برای پاک‌سازی فایل‌های نشت‌کرده در خبر تکراری/خطا).
 */
export function signDeleteObject({ key, settings = config.objectStorage, now = new Date() }) {
  const endpoint = new URL(settings.endpoint)
  const canonicalUri = `${endpoint.pathname.replace(/\/+$/, '')}/${encodeURIComponent(settings.bucket)}/${encodeKeyPath(key)}`
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = sha256Hex('')

  const headers = {
    host: endpoint.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  }
  const signedHeaderNames = Object.keys(headers).sort()
  const canonicalHeaders = signedHeaderNames.map((name) => `${name}:${headers[name]}\n`).join('')
  const signedHeaders = signedHeaderNames.join(';')

  const canonicalRequest = ['DELETE', canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const scope = `${dateStamp}/${settings.region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')

  const kDate = hmac(`AWS4${settings.secretAccessKey}`, dateStamp)
  const kRegion = hmac(kDate, settings.region)
  const kService = hmac(kRegion, 's3')
  const kSigning = hmac(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  const { host: _host, ...sendHeaders } = headers
  return {
    url: `${endpoint.origin}${canonicalUri}`,
    headers: {
      ...sendHeaders,
      authorization: `AWS4-HMAC-SHA256 Credential=${settings.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  }
}

export async function deletePublicObject({ key, settings = config.objectStorage, fetchImpl = fetch }) {
  const { url, headers } = signDeleteObject({ key, settings })
  const response = await fetchImpl(url, {
    method: 'DELETE',
    headers,
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok && response.status !== 404) {
    const detail = await response.text().catch(() => '')
    throw new Error(`object storage DELETE failed: ${response.status} ${detail.slice(0, 200)}`)
  }
}
