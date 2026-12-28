import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { createPushTransport, isPermanentPushError } from '../src/lib/pushTransport.js'
import {
  dispatchPushEventsBatch,
  enqueuePushEvent,
  findMatchingSubscriptions,
  purgePushDeliveryReceipts,
} from '../src/lib/pushEvents.js'

const runId = randomUUID().slice(0, 8)
const silent = { info() {}, warn() {}, error() {} }

const WEB_ENDPOINT_1 = `https://push.example.test/${runId}-web-1`
const WEB_ENDPOINT_2 = `https://push.example.test/${runId}-web-2`
const FCM_TOKEN_IOS = `fcm-ios-token-${runId}-1234567890`
const FCM_TOKEN_ANDROID = `fcm-and-token-${runId}-1234567890`

let app
let createdNewsCategorySlug
let createdJobCategorySlug
let createdCitySlug
let adminCookie
let adminUserId
const createdSubIds = []
const createdEventIds = []
const createdNewsIds = []

before(async () => {
  app = await buildApp({ logger: false })

  const { rows: newsCats } = await query('SELECT slug FROM news_categories WHERE is_active LIMIT 1')
  createdNewsCategorySlug = newsCats[0]?.slug ?? 'sweden'

  const { rows: jobCats } = await query('SELECT slug FROM job_categories WHERE is_active LIMIT 1')
  createdJobCategorySlug = jobCats[0]?.slug ?? 'it'

  const { rows: cities } = await query('SELECT slug FROM locations LIMIT 1')
  createdCitySlug = cities[0]?.slug ?? 'stockholm'

  // نشست ادمین آزمایشی برای بررسی مسیرهای پنل
  const adminEmail = `push-admin-${runId}@example.test`
  const { rows: userRows } = await query(
    `INSERT INTO users (email, display_name, password_hash, role, email_verified_at)
     VALUES ($1, 'Push Admin', 'scrypt$16384$8$1$dGVzdHNhbHQ=$dGVzdGhhc2g=', 'admin', now())
     RETURNING id`,
    [adminEmail],
  )
  adminUserId = userRows[0].id
  // ساخت نشست مستقیم در DB تا تست به پسورد سخت‌کد وابسته نباشد
  const { createHash, randomBytes } = await import('node:crypto')
  const rawSid = randomBytes(32).toString('hex')
  const hashSid = createHash('sha256').update(rawSid).digest('hex')
  await query(
    `INSERT INTO user_sessions (user_id, token_hash, expires_at, step_up_until)
     VALUES ($1, $2, now() + interval '1 day', now() + interval '1 hour')`,
    [adminUserId, hashSid],
  )
  adminCookie = `tillsamans_sid=${rawSid}`
})

after(async () => {
  if (createdEventIds.length) {
    await query('DELETE FROM push_events WHERE id = ANY($1::bigint[])', [createdEventIds])
  }
  await query("DELETE FROM push_events WHERE title LIKE $1", [`%${runId}%`])
  if (createdSubIds.length) {
    await query('DELETE FROM push_subscriptions WHERE id = ANY($1::bigint[])', [createdSubIds])
  }
  if (createdNewsIds.length) {
    await query('DELETE FROM news_articles WHERE id = ANY($1::bigint[])', [createdNewsIds])
  }
  if (adminUserId) {
    await query('DELETE FROM users WHERE id = $1', [adminUserId])
  }
  await app?.close()
  await closePool()
})

test('isPermanentPushError خطاهای دائمی Web Push و FCM را درست تشخیص می‌دهد', () => {
  assert.equal(isPermanentPushError({ statusCode: 404 }), true)
  assert.equal(isPermanentPushError({ statusCode: 410 }), true)
  assert.equal(isPermanentPushError({ code: 'messaging/registration-token-not-registered' }), true)
  assert.equal(isPermanentPushError({ code: 'messaging/invalid-registration-token' }), true)
  assert.equal(isPermanentPushError({ statusCode: 503 }), false)
  assert.equal(isPermanentPushError({ code: 'messaging/internal-error' }), false)
  assert.equal(isPermanentPushError(null), false)
})

test('createPushTransport در نبود کلیدها حالت dry-run دارد و در حالت زنده Web و FCM را می‌فرستد', async () => {
  const dry = createPushTransport({}, { logger: silent })
  assert.equal(dry.mode, 'dry-run')
  const dryResult = await dry.sendBatch(
    [{ id: '1', platform: 'web', deviceToken: 'x', webSubscription: { endpoint: 'https://a' } }],
    { title: 'تیتر', body: 'متن', targetUrl: '/news', channel: 'news' },
  )
  assert.equal(dryResult.dryRun, true)
  assert.deepEqual(dryResult.sentIds, ['1'])

  const sentUrls = []
  const liveTransport = createPushTransport(
    {
      vapidPublicKey: 'BFakePublicKeyForUnitTest00000000000000000000000000000000000000000000000000000000000000',
      vapidPrivateKey: 'FakePrivateKeyForUnitTest000000000000000000',
      vapidSubject: 'mailto:test@hamvatan.se',
    },
    {
      logger: silent,
      webPushClient: {
        setVapidDetails() {},
        async sendNotification(sub) {
          sentUrls.push(sub.endpoint)
          if (sub.endpoint.includes('gone')) {
            const err = new Error('Gone')
            err.statusCode = 410
            throw err
          }
        },
      },
      fcmClient: {
        async sendEachForMulticast({ tokens }) {
          return {
            responses: tokens.map((token) =>
              token.includes('dead')
                ? { success: false, error: { code: 'messaging/registration-token-not-registered' } }
                : { success: true },
            ),
          }
        },
      },
    },
  )

  assert.equal(liveTransport.mode, 'live')
  const batchRes = await liveTransport.sendBatch(
    [
      { id: '10', platform: 'web', webSubscription: { endpoint: 'https://ok.test/1', keys: { p256dh: 'a', auth: 'b' } } },
      { id: '11', platform: 'web', webSubscription: { endpoint: 'https://gone.test/2', keys: { p256dh: 'a', auth: 'b' } } },
      { id: '12', platform: 'ios', deviceToken: 'good-ios-token-12345678' },
      { id: '13', platform: 'android', deviceToken: 'dead-and-token-12345678' },
    ],
    { title: 'تیتر آزمایشی', body: 'متن آزمایشی', targetUrl: '/news/test', channel: 'news', entityType: 'news', entityId: '5' },
  )
  assert.deepEqual(batchRes.sentIds, ['10', '12'])
  assert.deepEqual(batchRes.deactivatedIds, ['11', '13'])
})

test('API عمومی اشتراک مهمان، حفاظت manageSecret و لغو اشتراک', async () => {
  const cfgRes = await app.inject({ method: 'GET', url: '/api/push/config' })
  assert.equal(cfgRes.statusCode, 200)
  const cfgBody = cfgRes.json()
  assert.equal(typeof cfgBody.enabled, 'boolean')

  // ثبت Web Push مهمان بدون لاگین
  const subWebRes = await app.inject({
    method: 'POST',
    url: '/api/push/subscribe',
    payload: {
      platform: 'web',
      webSubscription: {
        endpoint: WEB_ENDPOINT_1,
        keys: { p256dh: 'BOr7fakeKey1234567890abcdef', auth: 'authSecret123456' },
      },
      preferences: [
        { channel: 'news', categorySlug: createdNewsCategorySlug },
        { channel: 'job', categorySlug: createdJobCategorySlug, citySlug: createdCitySlug, q: 'React' },
      ],
    },
  })
  assert.equal(subWebRes.statusCode, 200)
  const webSub = subWebRes.json()
  createdSubIds.push(webSub.subscriptionId)
  assert.ok(webSub.manageSecret.length >= 20)
  assert.equal(webSub.preferences.length, 2)

  // تلاش تغییر تنظیمات با manageSecret اشتباه -> 403
  const forbiddenRes = await app.inject({
    method: 'PATCH',
    url: '/api/push/preferences',
    payload: {
      subscriptionId: webSub.subscriptionId,
      manageSecret: 'wrong-secret-000000000000000000',
      preferences: [{ channel: 'news' }],
    },
  })
  assert.equal(forbiddenRes.statusCode, 403)

  // تغییر تنظیمات با manageSecret معتبر -> 200
  const okPrefRes = await app.inject({
    method: 'PATCH',
    url: '/api/push/preferences',
    payload: {
      subscriptionId: webSub.subscriptionId,
      manageSecret: webSub.manageSecret,
      preferences: [
        { channel: 'news', categorySlug: createdNewsCategorySlug },
        { channel: 'job', categorySlug: createdJobCategorySlug, citySlug: createdCitySlug, q: 'React' },
        { channel: 'classified', citySlug: createdCitySlug },
      ],
    },
  })
  assert.equal(okPrefRes.statusCode, 200)
  assert.equal(okPrefRes.json().preferences.length, 3)

  // ثبت اشتراک Capacitor iOS و Android
  const subIosRes = await app.inject({
    method: 'POST',
    url: '/api/push/subscribe',
    payload: {
      platform: 'ios',
      deviceToken: FCM_TOKEN_IOS,
      preferences: [{ channel: 'news' }],
    },
  })
  assert.equal(subIosRes.statusCode, 200)
  createdSubIds.push(subIosRes.json().subscriptionId)

  const subAndRes = await app.inject({
    method: 'POST',
    url: '/api/push/subscribe',
    payload: {
      platform: 'android',
      deviceToken: FCM_TOKEN_ANDROID,
      preferences: [{ channel: 'classified', q: 'دوچرخه' }],
    },
  })
  assert.equal(subAndRes.statusCode, 200)
  createdSubIds.push(subAndRes.json().subscriptionId)

  // ثبت یک اشتراک وب اضافه برای آزمایش لغو اشتراک و پاک‌سازی توکن خراب
  const subWeb2Res = await app.inject({
    method: 'POST',
    url: '/api/push/subscribe',
    payload: {
      platform: 'web',
      webSubscription: {
        endpoint: WEB_ENDPOINT_2,
        keys: { p256dh: 'BOr7fakeKey2234567890abcdef', auth: 'authSecret223456' },
      },
      preferences: [{ channel: 'news' }],
    },
  })
  assert.equal(subWeb2Res.statusCode, 200)
  const webSub2 = subWeb2Res.json()
  createdSubIds.push(webSub2.subscriptionId)

  const zeroIdUnsubRes = await app.inject({
    method: 'POST',
    url: '/api/push/unsubscribe',
    payload: {
      subscriptionId: '0',
      manageSecret: webSub2.manageSecret,
    },
  })
  assert.equal(zeroIdUnsubRes.statusCode, 422)

  const unsubRes = await app.inject({
    method: 'POST',
    url: '/api/push/unsubscribe',
    payload: {
      subscriptionId: webSub2.subscriptionId,
      manageSecret: webSub2.manageSecret,
    },
  })
  assert.equal(unsubRes.statusCode, 200)
  assert.equal(unsubRes.json().deactivated, true)
})

test('تطبیق مخاطب، ضدتکرار و غیرفعال‌سازی توکن مرده در dispatchPushEventsBatch', async () => {
  // ساخت رویداد شغلی منطبق با webSub (React + Stockholm + دسته کاری)
  const evJob = await enqueuePushEvent(
    { query },
    {
      entityType: 'job',
      entityId: 900_000_001,
      triggerKind: 'publish',
      channel: 'job',
      categorySlug: createdJobCategorySlug,
      citySlug: createdCitySlug,
      pushScope: 'category',
      title: `توسعه‌دهنده React ارشد ${runId}`,
      body: 'موقعیت تمام‌وقت در استکهلم',
      targetUrl: `/jobs/react-dev-${runId}`,
    },
  )
  assert.ok(evJob?.id)
  createdEventIds.push(evJob.id)

  // ضدتکرار: فراخوانی دوباره برای همان (job, entityId, publish) نباید ردیف دوم بسازد
  const duplicate = await enqueuePushEvent(
    { query },
    {
      entityType: 'job',
      entityId: 900_000_001,
      triggerKind: 'publish',
      channel: 'job',
      categorySlug: createdJobCategorySlug,
      citySlug: createdCitySlug,
      pushScope: 'category',
      title: `توسعه‌دهنده React ارشد ${runId}`,
      body: 'تکراری',
      targetUrl: `/jobs/react-dev-${runId}`,
    },
  )
  assert.equal(duplicate, null)

  // تطبیق دقیق مخاطبان رویداد شغلی
  const { rows: [fullEv] } = await query('SELECT * FROM push_events WHERE id = $1', [evJob.id])
  const matched = await findMatchingSubscriptions(fullEv)
  assert.ok(matched.some((m) => m.platform === 'web' && m.deviceToken === WEB_ENDPOINT_1))
  assert.ok(!matched.some((m) => m.platform === 'android'))

  // رویداد خبری فوری + شبیه‌سازی ۴۱۰ روی وب و موفقیت روی iOS
  const evNews = await enqueuePushEvent(
    { query },
    {
      entityType: 'news',
      entityId: 900_000_002,
      triggerKind: 'publish',
      channel: 'news',
      categorySlug: createdNewsCategorySlug,
      pushScope: 'urgent',
      title: `خبر فوری ${runId}`,
      body: 'متن کوتاه خبر فوری برای آزمایش',
      targetUrl: `/news/urgent-${runId}`,
    },
  )
  createdEventIds.push(evNews.id)

  // در تست قبلی آگهی‌های صف‌شدهٔ باقی‌مانده نباید جلوی ترتیب ارسال رویدادهای این فایل را بگیرند.
  let eventsProcessed = 0
  let batch
  do {
    batch = await dispatchPushEventsBatch({
      logger: silent,
      transport: {
        async sendBatch(deliveries) {
          const sentIds = []
          const deactivatedIds = []
          for (const d of deliveries) {
            if (d.platform === 'ios') deactivatedIds.push(d.id)
            else sentIds.push(d.id)
          }
          return { sentIds, failedIds: [], deactivatedIds, lastError: 'unregistered' }
        },
      },
    })
    eventsProcessed += batch.eventsProcessed
  } while (batch.eventsProcessed > 0)

  assert.equal(eventsProcessed >= 2, true)
  const { rows: iosRows } = await query('SELECT is_active FROM push_subscriptions WHERE device_token = $1', [FCM_TOKEN_IOS])
  assert.equal(iosRows[0].is_active, false)

  const removed = await purgePushDeliveryReceipts({ days: 30, logger: silent })
  assert.equal(typeof removed, 'number')
})

test('پنل ادمین: انتشار خبر با sendPush، آمار پوش و broadcast دستی', async () => {
  const { rows: sources } = await query('SELECT slug FROM news_sources LIMIT 1')
  const sourceSlug = sources[0]?.slug ?? null

  const createRes = await app.inject({
    method: 'POST',
    url: '/api/admin/news',
    headers: {
      cookie: adminCookie,
      'x-csrf-token': 'test',
    },
    payload: {
      title: `خبر پوش ادمین ${runId}`,
      slug: null,
      categorySlug: createdNewsCategorySlug,
      sourceSlug,
      sourceUrl: null,
      summary: `خلاصه خبر پوش ${runId}`,
      titleSv: null,
      excerptSv: null,
      body: `متن کامل خبر پوش ${runId}`,
      readingTime: 2,
      status: 'published',
      publishedAt: null,
      sendPush: true,
      pushScope: 'urgent',
    },
  })
  // CSRF check may require matching cookie if isBrowserRequest (Origin/Referer set);
  // inject without Origin bypasses browser-CSRF check cleanly just like other tests.
  assert.equal(createRes.statusCode, 201)
  const created = createRes.json()
  createdNewsIds.push(created.id)

  const ovRes = await app.inject({
    method: 'GET',
    url: '/api/admin/push/overview',
    headers: { cookie: adminCookie },
  })
  assert.equal(ovRes.statusCode, 200)
  assert.ok(ovRes.json().subscribers.totalActive >= 1)

  const evRes = await app.inject({
    method: 'GET',
    url: '/api/admin/push/events?channel=news&limit=10',
    headers: { cookie: adminCookie },
  })
  assert.equal(evRes.statusCode, 200)
  assert.ok(evRes.json().items.some((e) => e.entityId === created.id))

  const bcRes = await app.inject({
    method: 'POST',
    url: '/api/admin/push/broadcast',
    headers: { cookie: adminCookie },
    payload: {
      title: `اطلاعیه هم‌وطن ${runId}`,
      body: 'پیام آزمایشی از پنل مدیریت',
      channel: 'news',
      targetUrl: '/news',
    },
  })
  assert.equal(bcRes.statusCode, 201)
  const bcEvent = bcRes.json().event
  if (bcEvent?.id) createdEventIds.push(bcEvent.id)

  for (const badTarget of ['/news/../admin', '/%2e%2e/admin', '/news/%2f%2fevil.test']) {
    const badRes = await app.inject({
      method: 'POST',
      url: '/api/admin/push/broadcast',
      headers: { cookie: adminCookie },
      payload: {
        title: `اطلاعیه نامعتبر ${runId}`,
        body: 'آزمون رد مسیر غیرمجاز در broadcast',
        channel: 'news',
        targetUrl: badTarget,
      },
    })
    assert.equal(badRes.statusCode, 422, `مسیر ${badTarget} باید رد شود`)
  }
})

test('بازیابی اشتراک موبایل پس از پاک‌شدن localStorage و broadcast فوری برای کانال‌های job/classified', async () => {
  // ثبت مجدد iOS با همان deviceToken بدون manageSecret باید موفق شود و کلید تازه بدهد (نه قفل دائمی 403)
  const recovered = await app.inject({
    method: 'POST',
    url: '/api/push/subscribe',
    payload: {
      platform: 'ios',
      deviceToken: FCM_TOKEN_IOS,
      preferences: [{ channel: 'news' }, { channel: 'classified', q: 'لپ‌تاپ' }],
    },
  })
  assert.equal(recovered.statusCode, 200, recovered.body)
  assert.ok(recovered.json().manageSecret.length >= 20)

  // کلید مدیریت اشتباه همچنان 403 می‌دهد
  const wrongSecret = await app.inject({
    method: 'POST',
    url: '/api/push/subscribe',
    payload: {
      platform: 'ios',
      deviceToken: FCM_TOKEN_IOS,
      manageSecret: 'wrong-secret-11111111111111111111',
      preferences: [{ channel: 'news' }],
    },
  })
  assert.equal(wrongSecret.statusCode, 403)

  // ارسال فوری (urgent) به کانال classified باید مشترکین دارای کلیدواژه/دسته را هم شامل شود
  const urgentClassified = await enqueuePushEvent(
    { query },
    {
      entityType: 'broadcast',
      entityId: null,
      triggerKind: 'broadcast',
      channel: 'classified',
      categorySlug: null,
      citySlug: null,
      pushScope: 'urgent',
      title: `اطلاعیه فوری نیازمندی ${runId}`,
      body: 'اطلاع‌رسانی عمومی بخش آگهی‌ها',
      targetUrl: '/classifieds',
    },
  )
  assert.ok(urgentClassified?.id)
  createdEventIds.push(urgentClassified.id)
  const { rows: [evRow] } = await query('SELECT * FROM push_events WHERE id = $1', [urgentClassified.id])
  const matched = await findMatchingSubscriptions(evRow)
  assert.ok(
    matched.some((m) => m.platform === 'android' && m.deviceToken === FCM_TOKEN_ANDROID),
    'مشترک اندرویدی دارای فیلتر کلیدواژه باید broadcast فوری classified را دریافت کند',
  )
})
