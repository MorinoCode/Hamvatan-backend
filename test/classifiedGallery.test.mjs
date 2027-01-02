import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { buildApp } from '../src/app.js'
import { query } from '../src/db/pool.js'

let app
let categorySlug
const createdUserIds = []
const createdAdIds = []

function authHeaders(res) {
  const header = res.headers['set-cookie']
  const list = Array.isArray(header) ? header : header ? [header] : []
  const pairs = list.map((c) => c.split(';')[0])
  const csrfPair = pairs.find((p) => p.startsWith('tillsamans_csrf='))
  const csrf = csrfPair ? decodeURIComponent(csrfPair.split('=').slice(1).join('=')) : ''
  return { cookie: pairs.join('; '), 'x-csrf-token': csrf }
}

before(async () => {
  app = await buildApp()
  const { rows } = await query('SELECT slug FROM classified_categories WHERE is_active LIMIT 1')
  categorySlug = rows[0].slug
})

after(async () => {
  if (createdAdIds.length) {
    await query('DELETE FROM classified_ads WHERE id = ANY($1::bigint[])', [createdAdIds])
  }
  if (createdUserIds.length) {
    await query('DELETE FROM users WHERE id = ANY($1::bigint[])', [createdUserIds])
  }
  await app.close()
})

test('ثبت، مشاهده جزئیات و ویرایش آگهی متفرقه با گالری چندتصویری (تا ۶ عکس)', async () => {
  const email = `gallery-${Date.now()}@example.test`
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    payload: { email, password: 'GalleryStrong#Password99' },
  })
  assert.equal(signup.statusCode, 201)
  createdUserIds.push(signup.json().user.id)
  const headers = authHeaders(signup)

  const img1 = '/api/media/classifieds/11111111-1111-4111-8111-111111111111.webp'
  const img2 = '/api/media/classifieds/22222222-2222-4222-8222-222222222222.webp'
  const img3 = '/api/media/classifieds/33333333-3333-4333-8333-333333333333.webp'

  // بیش از ۶ عکس باید با ۴۲۲ رد شود
  const tooMany = await app.inject({
    method: 'POST',
    url: '/api/classifieds',
    headers,
    payload: {
      title: 'آگهی بیش از حد عکس',
      description: 'توضیحات کامل آگهی تستی با تعداد عکس زیاد',
      categorySlug,
      priceType: 'negotiable',
      contactName: 'تست',
      contactEmail: email,
      images: Array.from({ length: 7 }, (_, i) => ({
        url: `/api/media/classifieds/${i}1111111-1111-4111-8111-111111111111.webp`,
        width: 800,
        height: 600,
      })),
    },
  })
  assert.equal(tooMany.statusCode, 422)

  const createRes = await app.inject({
    method: 'POST',
    url: '/api/classifieds',
    headers,
    payload: {
      title: 'آپارتمان چندتصویری استکهلم',
      description: 'توضیحات کامل آگهی متفرقه با دو تصویر برای تست گالری',
      categorySlug,
      priceType: 'per_month',
      priceAmount: 14000,
      contactName: 'سارا',
      contactEmail: email,
      images: [
        { url: img1, width: 800, height: 600 },
        { url: img2, width: 1024, height: 768 },
      ],
    },
  })
  assert.equal(createRes.statusCode, 201, createRes.body)
  const created = createRes.json()
  createdAdIds.push(created.id)

  // انتشار برای تست GET /api/classifieds/:slug
  await query("UPDATE classified_ads SET status = 'active', published_at = now() - interval '1 minute' WHERE id = $1", [
    created.id,
  ])

  const detail = await app.inject({ method: 'GET', url: `/api/classifieds/${created.slug}` })
  assert.equal(detail.statusCode, 200, detail.body)
  const body = detail.json()
  assert.equal(body.image.url, img1)
  assert.equal(body.images.length, 2)
  assert.equal(body.images[1].url, img2)

  // ویرایش گالری از طریق /api/my/listings/classified/:id (جایگزینی به ۳ عکس)
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/api/my/listings/classified/${created.id}`,
    headers,
    payload: {
      title: 'آپارتمان سه‌تصویری استکهلم',
      description: 'توضیحات ویرایش‌شده آگهی متفرقه با سه تصویر برای تست',
      categorySlug,
      citySlug: null,
      priceType: 'per_month',
      priceAmount: 14500,
      contactName: 'سارا',
      contactEmail: email,
      contactPhone: null,
      images: [
        { url: img2, width: 1024, height: 768 },
        { url: img3, width: 800, height: 600 },
      ],
    },
  })
  assert.equal(patchRes.statusCode, 200, patchRes.body)
  assert.equal(patchRes.json().content.imageUrl, img2)
  assert.equal(patchRes.json().content.images.length, 2)
  assert.equal(patchRes.json().content.images[1].url, img3)
})
