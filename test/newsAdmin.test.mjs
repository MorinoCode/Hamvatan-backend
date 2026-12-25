import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import sharp from 'sharp'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'

// مدیریت اخبار: مدیر باید بتواند خبر بسازد، ویرایش کند و حذف کند و همان ردیف
// دقیقاً در /api/news دیده شود. ساختار عمومی (خلاصه/دسته/منبع/پاراگراف‌ها)
// و صفحه‌بندی ۱۰تایی هم از مسیر واقعی API بررسی می‌شوند.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `news-admin-${runId}@example.test`
const MODERATOR_EMAIL = `news-mod-${runId}@example.test`
const MEMBER_EMAIL = `news-member-${runId}@example.test`
const PASSWORD = 'NewsAdmin123'
const SLUG_PREFIX = `news-test-${runId}`

let app
let adminCookie
let adminCsrf
let moderatorCookie
let memberCookie
const createdIds = []

async function api(method, url, { body, cookie } = {}) {
  const fullUrl = url.startsWith('/api/') ? url : `/api${url}`
  const response = await app.inject({
    method,
    url: fullUrl,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.120',
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })

  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed, headers: response.headers }
}

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function signup(email, displayName, role) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.121',
    payload: { displayName, email, password: PASSWORD },
  })
  assert.equal(response.statusCode, 201, response.body)
  if (role !== 'member') await query('UPDATE users SET role = $1 WHERE email = $2', [role, email])
  return cookieOf(response)
}

function newsValues(overrides = {}) {
  return {
    title: `خبر آزمون ${runId}`,
    slug: '',
    categorySlug: 'migration',
    sourceSlug: 'migrationsverket',
    sourceUrl: 'https://www.migrationsverket.se',
    summary: 'خلاصه آزمون برای کارت خبر',
    body: 'پاراگراف اول.\n\nپاراگراف دوم.',
    readingTime: 3,
    status: 'published',
    publishedAt: null,
    ...overrides,
  }
}

async function createNews(overrides = {}) {
  const response = await api('POST', '/admin/news', { body: newsValues(overrides), cookie: adminCookie })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  createdIds.push(response.body.id)
  return response.body
}

before(async () => {
  app = await buildApp({ logger: false })
  adminCookie = await signup(ADMIN_EMAIL, 'مدیر خبر آزمون', 'admin')
  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { origin: ORIGIN, cookie: adminCookie },
  })
  adminCsrf = me.cookies.find((item) => item.name === 'tillsamans_csrf')?.value
  moderatorCookie = await signup(MODERATOR_EMAIL, 'ناظر خبر آزمون', 'moderator')
  memberCookie = await signup(MEMBER_EMAIL, 'کاربر خبر آزمون', 'member')
})

after(async () => {
  // audit حذف نمی‌شود تا زنجیره hash نشکند.
  if (createdIds.length) await query('DELETE FROM news_articles WHERE id = ANY($1::bigint[])', [createdIds])
  await query('DELETE FROM news_articles WHERE slug LIKE $1', [`${SLUG_PREFIX}%`])
  await query('DELETE FROM users WHERE email = ANY($1)', [
    [ADMIN_EMAIL, MODERATOR_EMAIL, MEMBER_EMAIL],
  ])
  await app.close()
  await closePool()
})

test('news management is closed to guests, members and moderators', async () => {
  const anonymous = await api('GET', '/admin/news')
  assert.equal(anonymous.status, 401)

  const member = await api('GET', '/admin/news', { cookie: memberCookie })
  assert.equal(member.status, 403)
  assert.equal(member.body.code, 'forbidden')

  const moderator = await api('POST', '/admin/news', {
    body: newsValues({ status: 'draft' }),
    cookie: moderatorCookie,
  })
  assert.equal(moderator.status, 403)
})

test('an admin creates a news row and the public page reads the same structure', async () => {
  const created = await createNews({
    title: `خبر منتشرشده ${runId}`,
    slug: `${SLUG_PREFIX}-published`,
  })

  assert.equal(created.status, 'published')
  assert.equal(created.categorySlug, 'migration')
  assert.equal(created.sourceSlug, 'migrationsverket')
  assert.ok(created.publishedAt, 'تاریخ انتشار ثبت شد')

  const detail = await api('GET', `/api/news/${SLUG_PREFIX}-published`)
  assert.equal(detail.status, 200, JSON.stringify(detail.body))
  assert.equal(detail.body.title, `خبر منتشرشده ${runId}`)
  assert.equal(detail.body.excerpt, 'خلاصه آزمون برای کارت خبر')
  assert.deepEqual(detail.body.body, ['پاراگراف اول.', 'پاراگراف دوم.'])
  assert.equal(detail.body.category, 'migration')
  assert.equal(detail.body.source, 'Migrationsverket')
  // نشانی خبر اصلی برای انتساب در JSON-LD (`isBasedOn`/`citation`).
  assert.equal(detail.body.sourceUrl, 'https://www.migrationsverket.se')
  assert.equal(detail.body.readingTime, 3)
  assert.equal(detail.body.coverImageUrl, undefined, 'خبر تصویر ندارد')
})

test('the public news list serves ten items per page', async () => {
  for (let index = 1; index <= 11; index += 1) {
    await createNews({
      title: `خبر صفحه‌بندی ${index} ${runId}`,
      slug: `${SLUG_PREFIX}-page-${index}`,
      summary: `خلاصه صفحه‌بندی ${index}`,
    })
  }

  const firstPage = await api('GET', '/api/news?limit=10')
  assert.equal(firstPage.status, 200, JSON.stringify(firstPage.body))
  assert.equal(firstPage.body.items.length, 10, 'هر صفحه دقیقاً ۱۰ خبر دارد')
  assert.equal(firstPage.body.limit, 10)
  assert.equal(firstPage.body.hasMore, true)
  assert.equal(firstPage.body.total, undefined, 'فهرست عمومی شمارش کل برنمی‌گرداند')

  const secondPage = await api(
    'GET',
    `/api/news?limit=10&cursor=${encodeURIComponent(firstPage.body.nextCursor)}`,
  )
  assert.equal(secondPage.status, 200)
  assert.ok(secondPage.body.items.length >= 1)
  assert.ok(
    !secondPage.body.items.some((item) => item.id === firstPage.body.items[0].id),
    'صفحه دوم با صفحه اول هم‌پوشانی ندارد',
  )
})

test('an admin edits a published news row and can pull it back to draft', async () => {
  const created = await createNews({ slug: `${SLUG_PREFIX}-edit` })

  const updated = await api('PATCH', `/admin/news/${created.id}`, {
    body: { title: `عنوان ویرایش‌شده ${runId}`, status: 'draft' },
    cookie: adminCookie,
  })
  assert.equal(updated.status, 200, JSON.stringify(updated.body))
  assert.equal(updated.body.title, `عنوان ویرایش‌شده ${runId}`)
  assert.equal(updated.body.status, 'draft')
  assert.equal(updated.body.body, 'پاراگراف اول.\n\nپاراگراف دوم.')

  const publicDetail = await api('GET', `/api/news/${SLUG_PREFIX}-edit`)
  assert.equal(publicDetail.status, 404, 'پیش‌نویس در سایت دیده نمی‌شود')

  const other = await createNews({ slug: `${SLUG_PREFIX}-other` })
  const conflict = await api('PATCH', `/admin/news/${created.id}`, {
    body: { slug: other.slug },
    cookie: adminCookie,
  })
  assert.equal(conflict.status, 422)
  assert.ok(conflict.body.fields.slug)

  const regenerated = await api('PATCH', `/admin/news/${created.id}`, {
    body: { slug: '' },
    cookie: adminCookie,
  })
  assert.equal(regenerated.status, 200, JSON.stringify(regenerated.body))
  assert.match(regenerated.body.slug, /^[a-z0-9]+(-[a-z0-9]+)*$/)
})

test('publishing without summary or body is rejected with field errors', async () => {
  const missingSummary = await api('POST', '/admin/news', {
    body: newsValues({ slug: `${SLUG_PREFIX}-no-summary`, summary: '' }),
    cookie: adminCookie,
  })
  assert.equal(missingSummary.status, 422)
  assert.equal(missingSummary.body.code, 'validation_failed')
  assert.ok(missingSummary.body.fields.summary)

  const missingBody = await api('POST', '/admin/news', {
    body: newsValues({ slug: `${SLUG_PREFIX}-no-body`, body: '' }),
    cookie: adminCookie,
  })
  assert.equal(missingBody.status, 422)
  assert.ok(missingBody.body.fields.body)

  const unknownCategory = await api('POST', '/admin/news', {
    body: newsValues({ slug: `${SLUG_PREFIX}-bad-category`, categorySlug: 'nope' }),
    cookie: adminCookie,
  })
  assert.equal(unknownCategory.status, 422)
  assert.ok(unknownCategory.body.fields.categorySlug)

  const duplicateSlug = await api('POST', '/admin/news', {
    body: newsValues({ slug: `${SLUG_PREFIX}-published` }),
    cookie: adminCookie,
  })
  assert.equal(duplicateSlug.status, 422)
  assert.ok(duplicateSlug.body.fields.slug)
})

test('an auto-generated slug is created when the form leaves it empty', async () => {
  const created = await createNews({
    title: `Generated ${runId}`,
    slug: '',
    status: 'draft',
  })
  assert.equal(created.slug, `generated-${runId}`)

  const duplicate = await createNews({ title: `Generated ${runId}`, slug: '', status: 'draft' })
  assert.equal(duplicate.slug, `generated-${runId}-2`, 'نشانی تکراری پسوند عددی می‌گیرد')
})

// ترجمهٔ سوئدی اختیاری است: خالی/فاصله یعنی «تعریف‌نشده» (NULL) و نیمه‌ترجمه
// در API عمومی اصلاً نمی‌آید تا تیتر/بدنهٔ سوئدی با متن فارسی قاطی نشود.
// «کامل» = تیتر + خلاصه + متن سوئدی؛ چون /sv بدون بدنهٔ سوئدی همان متن فارسی
// را نشان می‌داد (دلیل اضافه شدن body_sv).
test('Swedish fields are optional, trimmed to undefined and never exposed half-paired', async () => {
  const blank = await createNews({
    slug: `${SLUG_PREFIX}-sv-blank`,
    titleSv: '   ',
    excerptSv: '',
    bodySv: '  ',
  })
  // پنل «تعریف‌نشده» را null می‌گیرد، نه رشتهٔ خالی یا رشتهٔ "null".
  assert.equal(blank.titleSv, null)
  assert.equal(blank.excerptSv, null)
  assert.equal(blank.bodySv, '')

  const { rows: blankRows } = await query(
    'SELECT title_sv, excerpt_sv, body_sv FROM news_articles WHERE id = $1',
    [blank.id],
  )
  assert.equal(blankRows[0].title_sv, null, 'فاصلهٔ خالی باید NULL ذخیره شود')
  assert.equal(blankRows[0].excerpt_sv, null, 'رشتهٔ خالی باید NULL ذخیره شود')
  assert.equal(blankRows[0].body_sv.trim(), '', 'متن سوئدی خالی متن واقعی نیست')

  // نیمه‌ترجمه در پنل برای ویرایش می‌ماند، ولی در API عمومی دیده نمی‌شود.
  const partial = await createNews({
    slug: `${SLUG_PREFIX}-sv-partial`,
    titleSv: 'Halv rubrik',
    excerptSv: '   ',
  })
  assert.equal(partial.titleSv, 'Halv rubrik')

  const { rows: partialRows } = await query(
    'SELECT title_sv, excerpt_sv FROM news_articles WHERE id = $1',
    [partial.id],
  )
  assert.equal(partialRows[0].title_sv, 'Halv rubrik', 'دادهٔ نیمه‌ترجمه پاک نمی‌شود')
  assert.equal(partialRows[0].excerpt_sv, null)

  const partialPublic = await api('GET', `/api/news/${SLUG_PREFIX}-sv-partial`)
  assert.equal(partialPublic.status, 200)
  assert.equal(partialPublic.body.titleSv, undefined)
  assert.equal(partialPublic.body.excerptSv, undefined)
  assert.equal(partialPublic.body.bodySv, undefined)

  // تیتر و خلاصهٔ سوئدی بدون متن: هنوز نیمه‌ترجمه است (قلبِ همین تغییر).
  await createNews({
    slug: `${SLUG_PREFIX}-sv-no-body`,
    titleSv: 'Svensk rubrik',
    excerptSv: 'Svensk sammanfattning',
  })
  const noBodyPublic = await api('GET', `/api/news/${SLUG_PREFIX}-sv-no-body`)
  assert.equal(noBodyPublic.status, 200)
  assert.equal(noBodyPublic.body.titleSv, undefined)
  assert.equal(noBodyPublic.body.excerptSv, undefined)
  assert.equal(noBodyPublic.body.bodySv, undefined)

  // هر سه پر → نسخهٔ سوئدی واقعی در API عمومی.
  await createNews({
    slug: `${SLUG_PREFIX}-sv-complete`,
    titleSv: 'Svensk rubrik',
    excerptSv: 'Svensk sammanfattning',
    bodySv: 'Svensk brodtext.\n\nAndra stycket.',
  })
  const completePublic = await api('GET', `/api/news/${SLUG_PREFIX}-sv-complete`)
  assert.equal(completePublic.body.titleSv, 'Svensk rubrik')
  assert.equal(completePublic.body.excerptSv, 'Svensk sammanfattning')
  assert.deepEqual(completePublic.body.bodySv, ['Svensk brodtext.', 'Andra stycket.'])
})

// کاور خبر: همان URL آپلودشده در پنل، دیتابیس و API عمومی یکی است؛ خالی/null
// یعنی «بدون تصویر» (نه رشتهٔ خالی و نه رشتهٔ "null") تا og:image ساخته نشود.
// ابزار تحریریهٔ ترجمه: فیلتر «بدون نسخهٔ سوئدی» و شمارش پوشش در داشبورد باید
// همان قاعدهٔ سایت را دنبال کنند (هر دو فیلد سوئدی پر) و نیمه‌ترجمه حساب نشود.
test('the news list filters by Swedish coverage and the dashboard counts it', async () => {
  const withSwedish = await createNews({
    slug: `${SLUG_PREFIX}-coverage-yes`,
    titleSv: 'Svensk rubrik',
    excerptSv: 'Svensk sammanfattning',
    bodySv: 'Svensk brodtext.',
  })
  const withoutSwedish = await createNews({ slug: `${SLUG_PREFIX}-coverage-no` })
  const partial = await createNews({ slug: `${SLUG_PREFIX}-coverage-partial`, titleSv: 'Halv' })

  const missing = await api('GET', `/admin/news?swedish=no&q=${SLUG_PREFIX}-coverage&limit=50`, {
    cookie: adminCookie,
  })
  assert.equal(missing.status, 200)
  assert.deepEqual(
    missing.body.items.map((item) => item.id).sort(),
    [withoutSwedish.id, partial.id].sort(),
  )

  const complete = await api('GET', `/admin/news?swedish=yes&q=${SLUG_PREFIX}-coverage&limit=50`, {
    cookie: adminCookie,
  })
  assert.equal(complete.status, 200)
  assert.deepEqual(complete.body.items.map((item) => item.id), [withSwedish.id])

  // پارامتر نامعتبر همان ۴۲۲ اعتبارسنجی راست است، نه فیلتر بی‌اثر.
  const invalid = await api('GET', '/admin/news?swedish=maybe', { cookie: adminCookie })
  assert.equal(invalid.status, 422)

  const stats = await api('GET', '/admin/stats', { cookie: adminCookie })
  assert.equal(stats.status, 200)
  assert.ok(stats.body.counts.newsSwedish >= 1, 'حداقل یک خبر کامل سوئدی شمرده می‌شود')
  assert.ok(stats.body.counts.newsSwedish <= stats.body.counts.news)
})

test('the cover image is stored with its alt text, exposed publicly and clears', async () => {
  const cover = `/api/media/news/${randomUUID()}.png`
  const alt = 'صف متقاضیان در ادارهٔ مهاجرت'
  const created = await createNews({ slug: `${SLUG_PREFIX}-cover`, coverImageUrl: cover, imageAlt: alt })
  assert.equal(created.coverImageUrl, cover)
  assert.equal(created.imageAlt, alt)

  const { rows } = await query(
    'SELECT cover_image_url, image_alt FROM news_articles WHERE id = $1',
    [created.id],
  )
  assert.equal(rows[0].cover_image_url, cover)
  assert.equal(rows[0].image_alt, alt)

  const publicItem = await api('GET', `/api/news/${SLUG_PREFIX}-cover`)
  assert.equal(publicItem.status, 200)
  assert.equal(publicItem.body.image, cover)
  assert.equal(publicItem.body.imageAlt, alt)

  const cleared = await api('PATCH', `/admin/news/${created.id}`, {
    body: { coverImageUrl: null },
    cookie: adminCookie,
  })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.body.coverImageUrl, null)
  assert.equal(cleared.body.imageAlt, null, 'alt همراه تصویر پاک می‌شود')

  const after = await api('GET', `/api/news/${SLUG_PREFIX}-cover`)
  assert.equal(after.body.image, undefined, 'بدون کاور هیچ فیلد image نمی‌آید')

  // مسیر دلخواه یا رشتهٔ غیرنشانی پذیرفته نمی‌شود؛ فقط آپلود خودمان یا http(s).
  const rejected = await api('PATCH', `/admin/news/${created.id}`, {
    body: { coverImageUrl: '/etc/passwd' },
    cookie: adminCookie,
  })
  assert.equal(rejected.status, 422)
})

test('a cover image without alt text is rejected with a field error', async () => {
  const cover = `/api/media/news/${randomUUID()}.png`

  const created = await api('POST', '/admin/news', {
    body: newsValues({ slug: `${SLUG_PREFIX}-no-alt`, coverImageUrl: cover }),
    cookie: adminCookie,
  })
  assert.equal(created.status, 422)
  assert.ok(created.body.fields?.imageAlt, 'خطا کنار همان فیلد alt برمی‌گردد')

  // خبر بدون کاور همچنان معتبر است؛ alt فقط همراه تصویر معنا دارد.
  const withoutCover = await createNews({ slug: `${SLUG_PREFIX}-no-cover` })
  assert.equal(withoutCover.coverImageUrl, null)

  // و با متن جانشین ثبت می‌شود و همان در پنل برمی‌گردد.
  const withAlt = await createNews({
    slug: `${SLUG_PREFIX}-with-alt`,
    coverImageUrl: cover,
    imageAlt: '  تصویر کاور آزمون  ',
  })
  assert.equal(withAlt.imageAlt, 'تصویر کاور آزمون', 'alt تریم می‌شود')
})

/** بدنهٔ multipart ساده با یک فایل؛ همان چیزی که فرم پنل می‌فرستد. */
function multipartBody(buffer, filename, contentType) {
  const boundary = `----test${randomUUID().replaceAll('-', '')}`
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
  )
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
  return { body: Buffer.concat([head, buffer, tail]), boundary }
}

async function uploadImage(url, buffer) {
  const { body, boundary } = multipartBody(buffer, 'cover.png', 'image/png')
  const response = await app.inject({
    method: 'POST',
    url,
    headers: {
      origin: ORIGIN,
      cookie: `${adminCookie}; tillsamans_csrf=${adminCsrf}`,
      'x-csrf-token': adminCsrf,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
    remoteAddress: '203.0.113.122',
    payload: body,
  })

  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed }
}

test('a news cover narrower than 1200px is rejected, while other uploads stay unchanged', async () => {
  const narrow = await sharp({ create: { width: 800, height: 450, channels: 3, background: '#335577' } })
    .png()
    .toBuffer()
  const wide = await sharp({ create: { width: 1400, height: 788, channels: 3, background: '#335577' } })
    .png()
    .toBuffer()

  // کاور خبر: همان تصویر در og:image و image sitemap می‌رود، پس کف ۱۲۰۰px دارد.
  const tooSmall = await uploadImage('/api/admin/news-images', narrow)
  assert.equal(tooSmall.status, 422)
  assert.equal(tooSmall.body.code, 'image_too_small')
  assert.match(tooSmall.body.message, /1200/)

  const accepted = await uploadImage('/api/admin/news-images', wide)
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body))
  assert.equal(accepted.body.width, 1400)
  assert.match(accepted.body.url, /^\/api\/media\/news\/[0-9a-f-]{36}\.png$/)

  // آپلود آگهی همان کف را ندارد؛ تصویر ۸۰۰px برای بنر/کارت هنوز معتبر است.
  const adUpload = await uploadImage('/api/admin/ad-images', narrow)
  assert.equal(adUpload.status, 201, JSON.stringify(adUpload.body))
})

test('an admin deletes a news row and it disappears from the public page', async () => {
  const created = await createNews({ slug: `${SLUG_PREFIX}-delete` })

  const deleted = await api('DELETE', `/admin/news/${created.id}`, { cookie: adminCookie })
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
  assert.equal(deleted.body.ok, true)

  const publicDetail = await api('GET', `/api/news/${SLUG_PREFIX}-delete`)
  assert.equal(publicDetail.status, 404)

  const { rows } = await query('SELECT 1 FROM news_articles WHERE id = $1', [created.id])
  assert.equal(rows.length, 0, 'ردیف از دیتابیس حذف شد')

  const again = await api('DELETE', `/admin/news/${created.id}`, { cookie: adminCookie })
  assert.equal(again.status, 404)
})
