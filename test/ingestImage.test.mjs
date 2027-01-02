import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import test, { after, before } from 'node:test'
import sharp from 'sharp'
import { config } from '../src/config.js'
import {
  cleanupIngestedCoverImage,
  convertToWebp,
  CoverImageError,
  downloadRemoteImage,
  ingestCoverImage,
  isPublicAddress,
  setImageDownloaderForTests,
} from '../src/lib/ingestImage.js'
import { objectStorageConfigured, putPublicObject, signPutObject } from '../src/lib/objectStorage.js'

// کاور خبر دریافتی: دانلود امن (ضد SSRF)، تبدیل به WebP و ذخیره در R2/S3 یا
// دیسک. امضای S3 با خروجی SDK رسمی (@smithy/signature-v4) مقایسه و ثابت شده است.

const SETTINGS = { maxBytes: 64 * 1024, timeoutMs: 2000, maxWidth: 1600, quality: 80 }
const allowAll = { isAllowedAddress: () => true }

let server
let base
let png

before(async () => {
  png = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#fecc00' } }).png().toBuffer()
  server = http.createServer((req, res) => {
    if (req.url === '/ok.png') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(png)
    } else if (req.url === '/redirect') {
      res.writeHead(302, { location: '/ok.png' })
      res.end()
    } else if (req.url === '/loop') {
      res.writeHead(302, { location: '/loop' })
      res.end()
    } else if (req.url === '/to-ftp') {
      res.writeHead(302, { location: 'ftp://example.test/x' })
      res.end()
    } else if (req.url === '/declared-big') {
      res.writeHead(200, { 'content-length': String(SETTINGS.maxBytes + 1) })
      res.end()
    } else if (req.url === '/streamed-big') {
      res.writeHead(200)
      res.write(Buffer.alloc(SETTINGS.maxBytes))
      res.end(Buffer.alloc(10))
    } else if (req.url === '/slow') {
      setTimeout(() => res.end('late'), 5000).unref()
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
})

test('only public addresses are allowed', () => {
  for (const address of ['8.8.8.8', '151.101.1.69', '2606:4700::1111', '::ffff:8.8.8.8', '::ffff:808:808']) {
    assert.equal(isPublicAddress(address), true, address)
  }
  for (const address of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    'not-an-ip',
  ]) {
    assert.equal(isPublicAddress(address), false, address)
  }
})

test('private targets are refused before any request', async () => {
  for (const url of [`${base}/ok.png`, 'http://[::1]/x', 'http://localhost/x']) {
    await assert.rejects(downloadRemoteImage(url, SETTINGS), (error) => {
      assert.ok(error instanceof CoverImageError, String(error))
      assert.equal(error.code, 'blocked_address')
      return true
    })
  }
})

test('bad urls and protocols are refused', async () => {
  await assert.rejects(downloadRemoteImage('not a url', SETTINGS), { code: 'invalid_url' })
  await assert.rejects(downloadRemoteImage('file:///etc/passwd', SETTINGS), { code: 'invalid_url' })
  await assert.rejects(downloadRemoteImage('https://user:pass@example.test/cover.png', SETTINGS), { code: 'invalid_url' })
  await assert.rejects(downloadRemoteImage(`${base}/to-ftp`, SETTINGS, allowAll), { code: 'invalid_url' })
})

test('a reachable image is downloaded, following a redirect', async () => {
  assert.deepEqual(await downloadRemoteImage(`${base}/ok.png`, SETTINGS, allowAll), png)
  assert.deepEqual(await downloadRemoteImage(`${base}/redirect`, SETTINGS, allowAll), png)
})

test('redirect loops, errors, oversize bodies and slow servers fail cleanly', async () => {
  await assert.rejects(downloadRemoteImage(`${base}/loop`, SETTINGS, allowAll), { code: 'download_failed' })
  await assert.rejects(downloadRemoteImage(`${base}/missing`, SETTINGS, allowAll), { code: 'download_failed' })
  await assert.rejects(downloadRemoteImage(`${base}/declared-big`, SETTINGS, allowAll), { code: 'too_large' })
  await assert.rejects(downloadRemoteImage(`${base}/streamed-big`, SETTINGS, allowAll), { code: 'too_large' })
  await assert.rejects(downloadRemoteImage(`${base}/slow`, { ...SETTINGS, timeoutMs: 200 }, allowAll), {
    code: 'timeout',
  })
  await assert.rejects(downloadRemoteImage('http://127.0.0.1:1/x', SETTINGS, allowAll), { code: 'download_failed' })
})

test('images become WebP without upscaling; non-images are refused', async () => {
  const small = await convertToWebp(png, SETTINGS)
  assert.equal(small.width, 40)
  assert.equal((await sharp(small.buffer).metadata()).format, 'webp')

  const wide = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: '#000' } }).jpeg().toBuffer()
  const resized = await convertToWebp(wide, SETTINGS)
  assert.equal(resized.width, 1600)
  assert.equal(resized.height, 800)

  await assert.rejects(convertToWebp(Buffer.from('nope'), SETTINGS), { code: 'invalid_image' })
})

const R2 = {
  endpoint: 'https://abc123.r2.cloudflarestorage.com',
  region: 'auto',
  bucket: 'hamvatan-media',
  accessKeyId: 'AKID',
  secretAccessKey: 'SECRET',
  publicBaseUrl: 'https://media.example',
}

test('the S3 signature matches the official AWS signer', () => {
  const signed = signPutObject({
    key: 'news/2026/12/a b(1).webp',
    body: Buffer.from('hello webp'),
    contentType: 'image/webp',
    settings: R2,
    now: new Date('2026-12-16T12:00:00Z'),
  })
  assert.equal(signed.url, 'https://abc123.r2.cloudflarestorage.com/hamvatan-media/news/2026/12/a%20b%281%29.webp')
  assert.equal(
    signed.headers.authorization,
    'AWS4-HMAC-SHA256 Credential=AKID/20261216/auto/s3/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=6c0b4fdc562f4ad82299eccfdbb1805a5e5032d0265d46305dd94a2724c72b3f',
  )
  assert.equal(signed.headers['x-amz-date'], '20261216T120000Z')
  assert.equal(signed.headers.host, undefined)
})

test('an upload returns the public url and a failed upload throws', async () => {
  const calls = []
  const okFetch = async (url, init) => {
    calls.push({ url, init })
    return new Response(null, { status: 200 })
  }
  const url = await putPublicObject({
    key: 'news/x.webp',
    body: Buffer.from('x'),
    contentType: 'image/webp',
    settings: R2,
    fetchImpl: okFetch,
  })
  assert.equal(url, 'https://media.example/news/x.webp')
  assert.equal(calls[0].init.method, 'PUT')
  assert.equal(calls[0].init.headers['content-type'], 'image/webp')

  const failFetch = async () => new Response('AccessDenied', { status: 403 })
  await assert.rejects(
    putPublicObject({ key: 'k', body: Buffer.from('x'), contentType: 'image/webp', settings: R2, fetchImpl: failFetch }),
    /403 AccessDenied/,
  )
})

test('object storage counts as configured only with every setting present', () => {
  assert.equal(objectStorageConfigured(R2), true)
  assert.equal(objectStorageConfigured({ ...R2, publicBaseUrl: '' }), false)
  assert.equal(objectStorageConfigured({ ...R2, secretAccessKey: '' }), false)
})

test('ingestCoverImage stores locally without R2, and uses R2 when configured', async () => {
  const restoreDownloader = setImageDownloaderForTests(async () => png)
  const saved = { ...config.objectStorage }
  const realFetch = globalThis.fetch
  try {
    const local = await ingestCoverImage('https://cdn.example.test/a.png')
    assert.equal(local.storage, 'local')
    assert.match(local.url, /^\/api\/media\/news\/[0-9a-f-]{36}\.webp$/)
    const file = path.join(config.uploads.dir, local.url.split('/').at(-1))
    assert.equal((await sharp(await readFile(file)).metadata()).format, 'webp')
    await cleanupIngestedCoverImage(local)

    Object.assign(config.objectStorage, R2)
    const calls = []
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init })
      return new Response(null, { status: 200 })
    }
    const remote = await ingestCoverImage('https://cdn.example.test/a.png')
    assert.equal(remote.storage, 'object')
    assert.match(remote.url, /^https:\/\/media\.example\/news\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.webp$/)
    assert.match(calls[0].url, /^https:\/\/abc123\.r2\.cloudflarestorage\.com\/hamvatan-media\/news\//)
    assert.equal(calls[0].init.method, 'PUT')

    await cleanupIngestedCoverImage(remote)
    assert.equal(calls[1].init.method, 'DELETE')
    assert.equal(calls[1].url, calls[0].url)

    globalThis.fetch = async () => new Response('nope', { status: 500 })
    await assert.rejects(ingestCoverImage('https://cdn.example.test/a.png'), { code: 'storage_failed' })
  } finally {
    globalThis.fetch = realFetch
    Object.assign(config.objectStorage, saved)
    restoreDownloader()
  }
})
