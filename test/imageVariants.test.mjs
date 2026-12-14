import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after, before } from 'node:test'
import sharp from 'sharp'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closePool } from '../src/db/pool.js'
import {
  ensureVariant,
  planVariant,
  splitStoredName,
  storedImageWidth,
  variantFileName,
  variantWidths,
  writeEagerVariants,
} from '../src/lib/imageVariants.js'
import { runUploadGc } from '../src/lib/uploads.js'

// تصویر بهینه: هنگام آپلود همهٔ اندازه‌های WebP و AVIF ساخته می‌شوند، اندازه‌های
// جاافتاده در اولین درخواست ساخته و کش می‌شوند، و عرض بزرگ‌تر از اصل هرگز
// بزرگ‌نمایی نمی‌شود.

const runId = randomUUID().slice(0, 8)
let png
let jpeg

before(async () => {
  // یک بنر ۱۲۰۰×۳۰۰ با نویز، تا رمزگذاری واقعاً کاری داشته باشد.
  png = await sharp({
    create: { width: 1200, height: 300, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 40 } },
  })
    .png()
    .toBuffer()
  jpeg = await sharp(png).jpeg({ quality: 90 }).toBuffer()
})

after(async () => {
  await closePool()
})

test('نردبان اندازه‌ها و نام فایل نسخه‌ها', () => {
  const widths = variantWidths(1200)
  assert.equal(widths.at(-1), 1200, 'عرض اصلی همیشه بزرگ‌ترین گزینه است')
  assert.ok(widths.every((width) => width <= 1200))
  assert.deepEqual(widths, [...new Set(widths)].sort((a, b) => a - b))
  assert.deepEqual(variantWidths(20), [20], 'تصویر کوچک فقط خودش را دارد')

  assert.deepEqual(splitStoredName('a-b.png'), { base: 'a-b', ext: 'png' })
  assert.equal(variantFileName('a-b.png', 640, 'webp'), 'a-b-640.webp')
  assert.equal(variantFileName('a-b.jpeg', 320, 'avif'), 'a-b-320.avif')
})

test('عرض درخواستی: فقط نردبان یا عرض اصلی؛ بزرگ‌تر از اصل بزرگ‌نمایی نمی‌شود', () => {
  assert.deepEqual(planVariant(640, 1200), { width: 640 })
  assert.deepEqual(planVariant(1200, 1200), { width: 1200 })
  assert.deepEqual(planVariant(960, 500), { width: 500 }, 'کلمپ به عرض اصلی')
  assert.equal(planVariant(500, 1200), null, '۵۰۰ در نردبان نیست')
  assert.equal(planVariant(99999, 1200), null)
})

test('WebP و AVIF هر دو در آپلود ساخته می‌شوند و کوچک‌تر از فایل اصلی‌اند', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), `tillsamans-variants-${runId}-`))
  try {
    const name = `${randomUUID()}.png`
    await writeFile(path.join(dir, name), png)

    const written = await writeEagerVariants(png, name, 1200, { dir })
    assert.deepEqual(
      written.map((item) => `${item.width}.${item.format}`),
      variantWidths(1200).flatMap((size) => [`${size}.webp`, `${size}.avif`]),
      'هر اندازه در هر دو فرمت، در همان pass آپلود',
    )

    const widths = written.map((item) => item.width)
    assert.ok(widths.includes(320) && widths.includes(1200))
    for (const item of written) {
      const file = path.join(dir, variantFileName(name, item.width, item.format))
      const info = await stat(file)
      assert.equal(info.size, item.bytes)
      // از بافر می‌خوانیم تا libvips روی ویندوز فایل را قفل نگه ندارد.
      const meta = await sharp(await readFile(file)).metadata()
      assert.equal(meta.width, item.width)
      if (item.format === 'avif') assert.ok(['heif', 'avif'].includes(meta.format))
      else assert.equal(meta.format, 'webp')
      assert.ok(item.bytes < png.length, 'هر نسخه از فایل اصلی کوچک‌تر است')
    }

    // نسخهٔ AVIF آماده است، پس درخواست بعدی هیچ رمزگذاری‌ای ندارد.
    const avif = path.join(dir, variantFileName(name, 1200, 'avif'))
    const before = await stat(avif)
    assert.equal(await ensureVariant(name, 1200, 'avif', { dir }), avif)
    assert.equal((await stat(avif)).mtimeMs, before.mtimeMs)
  } finally {
    // libvips ممکن است لحظه‌ای فایل را باز نگه دارد؛ rm با تلاش دوباره.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('نسخهٔ جاافتاده در اولین درخواست ساخته و بار دوم دوباره رمزگذاری نمی‌شود', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), `tillsamans-avif-${runId}-`))
  try {
    const name = `${randomUUID()}.jpg`
    await writeFile(path.join(dir, name), jpeg)
    assert.equal(await storedImageWidth(name, { dir }), 1200)

    const file = await ensureVariant(name, 640, 'avif', { dir })
    const first = await stat(file)
    const meta = await sharp(await readFile(file)).metadata()
    assert.equal(meta.width, 640)
    assert.ok(['heif', 'avif'].includes(meta.format))

    const again = await ensureVariant(name, 640, 'avif', { dir })
    assert.equal(again, file)
    assert.equal((await stat(again)).mtimeMs, first.mtimeMs, 'فایل موجود دوباره ساخته نمی‌شود')

    // دو درخواست هم‌زمان یک نسخه می‌سازند، نه دو.
    const concurrent = await Promise.all([
      ensureVariant(name, 320, 'webp', { dir }),
      ensureVariant(name, 320, 'webp', { dir }),
    ])
    assert.equal(concurrent[0], concurrent[1])

    await assert.rejects(() => ensureVariant(name, 999, 'webp', { dir }))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('آپلود واقعی: هر دو فرمت همان‌جا ساخته می‌شوند و از مسیر عمومی سرو می‌شوند', async () => {
  const app = await buildApp({ logger: false })
  const boundary = `----tillsamans${runId}`
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="banner.png"\r\nContent-Type: image/png\r\n\r\n`,
  )
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
  const created = []

  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ad-requests/images',
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        origin: 'http://localhost:5173',
      },
      payload: Buffer.concat([head, png, tail]),
    })

    assert.equal(response.statusCode, 201, response.body)
    const body = response.json()
    assert.equal(body.width, 1200)
    assert.ok(Array.isArray(body.variants) && body.variants.length > 0, 'نسخه‌های آماده گزارش می‌شوند')
    assert.ok(
      body.variants.some((item) => item.format === 'webp') &&
        body.variants.some((item) => item.format === 'avif'),
      'AVIF هم در همان pass آپلود ساخته می‌شود، نه در اولین درخواست',
    )

    const base = body.url.replace(/\.png$/, '')
    const storedName = body.url.split('/').pop()
    created.push(body.url)

    // نسخهٔ WebP که هنگام آپلود ساخته شده، بدون تولید دوباره سرو می‌شود.
    const webp = await app.inject({ method: 'GET', url: `${base}-320.webp` })
    assert.equal(webp.statusCode, 200)
    assert.equal(webp.headers['content-type'], 'image/webp')
    assert.match(String(webp.headers['cache-control']), /immutable/)
    assert.equal(webp.rawPayload.subarray(0, 4).toString('ascii'), 'RIFF')
    assert.equal((await sharp(webp.rawPayload).metadata()).width, 320)

    // AVIF از فایل ساخته‌شده در آپلود سرو می‌شود؛ درخواست هیچ رمزگذاری‌ای ندارد.
    const avifFile = path.join(config.uploads.dir, variantFileName(storedName, 640, 'avif'))
    const beforeAvif = await stat(avifFile)
    const avif = await app.inject({ method: 'GET', url: `${base}-640.avif` })
    assert.equal(avif.statusCode, 200)
    assert.equal(avif.headers['content-type'], 'image/avif')
    assert.equal((await sharp(avif.rawPayload).metadata()).width, 640)
    assert.ok(avif.rawPayload.length < png.length)
    assert.equal((await stat(avifFile)).mtimeMs, beforeAvif.mtimeMs, 'نسخهٔ AVIF از قبل آماده بود')

    // عرض غیرمجاز یا تصویر ناموجود ۴۰۴ است، نه رمزگذاری دلخواه.
    assert.equal((await app.inject({ method: 'GET', url: `${base}-777.webp` })).statusCode, 404)
    assert.equal(
      (await app.inject({ method: 'GET', url: '/api/media/ad-requests/00000000-0000-4000-8000-000000000000-320.webp' }))
        .statusCode,
      404,
    )
    assert.equal((await app.inject({ method: 'GET', url: '/api/media/ad-requests/..%2Fetc%2Fpasswd' })).statusCode, 404)
  } finally {
    for (const url of created) {
      const name = url.split('/').pop()
      const slices = await readdir(config.uploads.dir).catch(() => [])
      for (const file of slices) {
        if (file.startsWith(name.replace(/\.png$/, ''))) {
          await unlink(path.join(config.uploads.dir, file)).catch(() => {})
        }
      }
    }
    await app.close()
  }
})

test('خطای نوشتن غیر از EEXIST به فراخواننده برمی‌گردد', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'variant-io-'))
  try {
    // نام مؤلفه ۲۵۴ کاراکتری برای فایل اصلی معتبر است، اما پسوند نسخه
    // (`-800.webp`) از سقف ۲۵۵ کاراکتری سیستم عبور می‌کند و writeFile خطا می‌دهد.
    const fileName = `${'a'.repeat(250)}.png`
    await writeFile(path.join(dir, fileName), png)
    await assert.rejects(
      ensureVariant(fileName, 800, 'webp', { dir, naturalWidth: 800 }),
      (error) => ['ENAMETOOLONG', 'ENOENT'].includes(error.code),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('GC نسخه‌های چنداندازه را همراه فایل اصلی بی‌ارجاع پاک می‌کند', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), `tillsamans-gc-${runId}-`))
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000)
  const name = `${randomUUID()}.png`

  try {
    await writeFile(path.join(dir, name), png)
    await writeFile(path.join(dir, variantFileName(name, 320, 'webp')), 'v')
    await writeFile(path.join(dir, variantFileName(name, 320, 'avif')), 'v')
    for (const file of [name, variantFileName(name, 320, 'webp'), variantFileName(name, 320, 'avif')]) {
      await utimes(path.join(dir, file), old, old)
    }

    const result = await runUploadGc({
      dir,
      runQuery: async () => ({ rows: [] }),
      minAgeMs: 0,
      maxDeletes: 10,
      logger: { info() {}, warn() {} },
    })

    assert.equal(result.removed, 1)
    assert.deepEqual(await readdir(dir), [], 'نسخه‌ها هم پاک می‌شوند')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
