import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'

// اثبات واقعی مسیر `PostgresRateLimitStore` روی PostgreSQL واقعی (همان
// `DATABASE_URL` تست‌ها، بدون mock): رزرو بلوکی، هم‌زمانی دو نمونه، پنجره و
// پاک‌سازی، و سقف دو لایه روی اپ واقعی.
process.env.RATE_LIMIT_STORE = 'postgres'

const { PostgresRateLimitStore } = await import('../src/lib/rateLimitStore.js')
const { config } = await import('../src/config.js')
const { buildApp } = await import('../src/app.js')
const { closePool, query } = await import('../src/db/pool.js')

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ns = (name) => `${name}-${runId}`

// شمارنده‌ی واقعی نوشتن‌ها در DB: trigger روی جدول شمارنده، نه شمارش در کد.
// هر INSERT/UPDATE یک ردیف در probe می‌گذارد، پس «تعداد نوشتن» را خودِ
// PostgreSQL می‌گوید.
async function createWriteProbe() {
  await query(`
    CREATE TABLE IF NOT EXISTS rate_limit_write_probe (
      id bigserial PRIMARY KEY,
      namespace text NOT NULL,
      at timestamptz NOT NULL DEFAULT now()
    )`)
  await query(`
    CREATE OR REPLACE FUNCTION rate_limit_write_probe_fn() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO rate_limit_write_probe (namespace) VALUES (NEW.namespace);
      RETURN NULL;
    END
    $$`)
  await query('DROP TRIGGER IF EXISTS rate_limit_write_probe_trg ON rate_limit_counters')
  await query(`
    CREATE TRIGGER rate_limit_write_probe_trg
    AFTER INSERT OR UPDATE ON rate_limit_counters
    FOR EACH ROW EXECUTE FUNCTION rate_limit_write_probe_fn()`)
}

async function dropWriteProbe() {
  await query('DROP TRIGGER IF EXISTS rate_limit_write_probe_trg ON rate_limit_counters')
  await query('DROP FUNCTION IF EXISTS rate_limit_write_probe_fn()')
  await query('DROP TABLE IF EXISTS rate_limit_write_probe')
}

const writes = async (namespace) => {
  const { rows } = await query(
    'SELECT count(*)::int AS n FROM rate_limit_write_probe WHERE namespace = $1',
    [namespace],
  )
  return rows[0].n
}

const storedHits = async (namespace, key) => {
  const { rows } = await query(
    'SELECT hits, reset_at FROM rate_limit_counters WHERE namespace = $1 AND bucket_key = $2',
    [namespace, key],
  )
  return rows[0] ?? null
}

const increment = (store, key, max, windowMs = 60_000) =>
  new Promise((resolve, reject) => {
    store.incr(key, (error, value) => (error ? reject(error) : resolve(value)), windowMs, max)
  })

before(async () => {
  assert.equal(config.rateLimitStore.driver, 'postgres', 'این فایل باید روی شمارنده‌ی مشترک اجرا شود')
  await createWriteProbe()
})

after(async () => {
  await query("DELETE FROM rate_limit_counters WHERE namespace LIKE $1", [`%-${runId}`])
  await dropWriteProbe()
  await query('DELETE FROM users WHERE email LIKE $1', [`rlpg-%-${runId}@example.test`])
  await closePool()
  delete process.env.RATE_LIMIT_STORE
})

test('یک بلوک از DB رزرو می‌شود و بقیه‌ی درخواست‌ها فقط در حافظه شمرده می‌شوند', async (t) => {
  const namespace = ns('proof-single')
  const store = new PostgresRateLimitStore({ routeNamespace: namespace, chunkSize: 20 })

  const currents = []
  for (let index = 0; index < 100; index += 1) {
    currents.push((await increment(store, 'ip', 300)).current)
  }

  const row = await storedHits(namespace, 'ip')
  const writeCount = await writes(namespace)
  t.diagnostic(
    `۱۰۰ درخواست یک کلید → ${writeCount} نوشتن در DB، hits ذخیره‌شده = ${row.hits}، شمارش آخر = ${currents.at(-1)}`,
  )

  assert.deepEqual(currents, Array.from({ length: 100 }, (_, index) => index + 1), 'شمارش پیوسته و صعودی است')
  assert.equal(writeCount, 5, '۱۰۰ درخواست = ۵ بلوک ۲۰تایی')
  assert.equal(row.hits, 100, 'دیتابیس مجموع بلوک‌های رزروشده را دارد')
})

test('در سقف‌های تنگ، بلوک از سقف بزرگ‌تر نیست و اولین درخواست ۴۲۹ نمی‌گیرد', async (t) => {
  for (const max of [12, 30]) {
    const namespace = ns(`proof-tight-${max}`)
    const store = new PostgresRateLimitStore({ routeNamespace: namespace, chunkSize: 20 })

    const currents = []
    for (let index = 0; index < max + 1; index += 1) {
      currents.push((await increment(store, 'user', max)).current)
    }
    const row = await storedHits(namespace, 'user')
    t.diagnostic(`سقف ${max}: اولین شمارش = ${currents[0]}، درخواست ${max + 1} = ${currents.at(-1)}`)

    assert.equal(currents[0], 1, 'درخواست اول ۴۲۹ نمی‌گیرد')
    assert.deepEqual(
      currents.slice(0, max),
      Array.from({ length: max }, (_, index) => index + 1),
      'تا سقف دقیقاً مجاز است',
    )
    assert.equal(currents.at(-1), max + 1, 'درخواست بعد از سقف رد می‌شود')
  }
})

test('دو نمونه‌ی مستقل روی یک DB از سقف رد نمی‌شوند و بعد از عبور دیگر نمی‌نویسند', async (t) => {
  const namespace = ns('proof-replica')
  const chunk = 20
  const max = 100
  const replicaA = new PostgresRateLimitStore({ routeNamespace: namespace, chunkSize: chunk })
  const replicaB = new PostgresRateLimitStore({ routeNamespace: namespace, chunkSize: chunk })

  // ۲۰۰ درخواست واقعاً هم‌زمان (Promise.all)، به‌صورت nوبتی بین دو نمونه.
  const results = []
  for (let batch = 0; batch < 20; batch += 1) {
    const wave = await Promise.all(
      Array.from({ length: 10 }, (_, index) => {
        const store = (batch * 10 + index) % 2 === 0 ? replicaA : replicaB
        return increment(store, 'shared', max)
      }),
    )
    results.push(...wave)
  }

  const allowed = results.filter((result) => result.current <= max).length
  const row = await storedHits(namespace, 'shared')
  t.diagnostic(
    `۲۰۰ درخواست هم‌زمان با ۲ نمونه (chunk=${chunk}, max=${max}): مجاز=${allowed}، hits ذخیره‌شده=${row.hits}`,
  )

  // slack مستند: هر نمونه تا chunk-1 شمارش اضافه دارد.
  assert.ok(allowed <= max + 2 * (chunk - 1), `مجاز (${allowed}) از سقف + slack بیشتر نشود`)
  assert.ok(allowed >= max - 2 * (chunk - 1), `سقف نباید بیش از slack زودتر بسته شود (${allowed})`)

  // حالا هر دو نمونه از سقف گذشته‌اند؛ درخواست‌های بعدی نباید نوشتنی در DB بسازند.
  const beforeBlocked = await writes(namespace)
  const blocked = []
  for (let index = 0; index < 40; index += 1) {
    blocked.push((await increment(index % 2 === 0 ? replicaA : replicaB, 'shared', max)).current)
  }
  const afterBlocked = await writes(namespace)
  t.diagnostic(`۴۰ درخواست بعد از سقف: نوشتن جدید = ${afterBlocked - beforeBlocked}`)

  assert.ok(blocked.every((current) => current > max), 'همه‌ی درخواست‌های فاز دوم بالای سقف‌اند')
  assert.equal(afterBlocked - beforeBlocked, 0, 'کلاینت مسدود هیچ نوشتنی در DB ندارد')
})

test('پنجره منقضی می‌شود، شمارنده از نو شروع می‌کند و purge ردیف تمام‌شده را حذف می‌کند', async (t) => {
  const namespace = ns('proof-window')
  const store = new PostgresRateLimitStore({ routeNamespace: namespace, chunkSize: 20 })
  const windowMs = 200

  const first = await increment(store, 'k', 300, windowMs)
  assert.equal(first.current, 1)

  await new Promise((resolve) => setTimeout(resolve, windowMs + 150))
  const afterExpiry = await increment(store, 'k', 300, windowMs)
  const row = await storedHits(namespace, 'k')
  t.diagnostic(`پس از انقضای پنجره: شمارش=${afterExpiry.current}، hits ذخیره‌شده=${row.hits}`)

  assert.equal(afterExpiry.current, 1, 'پنجره‌ی تازه از یک شروع می‌شود')
  assert.equal(row.hits, 20, 'رزرو پنجره‌ی تازه، نه جمع با پنجره‌ی قبلی')

  await query(
    "UPDATE rate_limit_counters SET reset_at = now() - interval '2 days' WHERE namespace = $1 AND bucket_key = 'k'",
    [namespace],
  )
  const { rows } = await query('SELECT purge_rate_limit_counters() AS removed')
  assert.ok(Number(rows[0].removed) >= 1)
  assert.equal(await storedHits(namespace, 'k'), null, 'ردیف تمام‌شده پاک شد')
})

test('سرور واقعی: ۳۰۰/دقیقه برای کاربر، سهمیه‌ی مستقل هر کاربر روی یک IP، و سقف IP ناشناس', async (t) => {
  const app = await buildApp({ logger: false })
  const password = 'RateLimitPass123!'
  const aliceEmail = `rlpg-alice-${runId}@example.test`
  const bobEmail = `rlpg-bob-${runId}@example.test`

  async function signup(email, ip) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: { origin: ORIGIN },
      remoteAddress: ip,
      payload: { displayName: 'آزمون سقف مشترک', email, password },
    })
    assert.equal(response.statusCode, 201, response.body)
    return response.cookies.find((item) => item.name === 'tillsamans_sid')?.value
  }

  // ثبت‌نام هر کاربر از IP خودش (سقف ثبت‌نام ۵ در ۱۵ دقیقه به‌ازای IP). IPها
  // از runId ساخته می‌شوند تا شمارنده‌ی باقی‌مانده از اجرای قبلی روی این اجرا
  // اثر نگذارد (شمارنده‌ی postgres بین اجراها می‌ماند).
  const seed = Number.parseInt(runId, 16)
  const address = (prefix, shift) =>
    `${prefix}.${(seed >> shift) % 250}.${(seed >> (shift + 8)) % 250}`
  const aliceCookie = await signup(aliceEmail, address('198.18', 0))
  const bobCookie = await signup(bobEmail, address('198.19', 0))

  // یک IP مشترک CGNAT برای هر دو کاربر
  const sharedIp = address('198.20', 4)
  const call = (cookie) =>
    app.inject({
      method: 'GET',
      url: '/api/health/live',
      remoteAddress: sharedIp,
      ...(cookie ? { cookies: { tillsamans_sid: cookie } } : {}),
    })

  try {
    // کاربر: سقف ۳۰۰. ۳۰۰ درخواست مجاز، درخواست ۳۰۱ لیمیت می‌شود.
    for (let attempt = 1; attempt <= 300; attempt += 1) {
      const response = await call(aliceCookie)
      assert.equal(response.statusCode, 200, `درخواست ${attempt}: ${response.body}`)
      if (attempt === 1) {
        assert.equal(response.headers['x-ratelimit-limit'], String(config.auth.globalRateLimit.max))
        assert.equal(response.headers['x-ratelimit-limit'], '300')
      }
    }
    const aliceLimited = await call(aliceCookie)
    assert.equal(aliceLimited.statusCode, 429, 'کاربر در درخواست ۳۰۱ لیمیت می‌شود')
    assert.equal(aliceLimited.json().code, 'rate_limited')

    // کاربر دوم روی همان IP: سهمیه‌ی خودش را دارد (همان چیزی که CGNAT را
    // از کار نمی‌اندازد).
    const bob = await call(bobCookie)
    t.diagnostic(
      `روی IP مشترک ${sharedIp}: آلیس ۴۲۹، باب ${bob.statusCode} و سقف ${bob.headers['x-ratelimit-limit']}`,
    )
    assert.equal(bob.statusCode, 200, 'کاربر دوم روی همان IP سهمیه‌ی سالم دارد')
    assert.equal(bob.headers['x-ratelimit-limit'], '300')

    // ترافیک ناشناس به‌ازای IP شمرده می‌شود و سقف advisory بالاتری دارد.
    const anonymous = await call(null)
    assert.equal(anonymous.statusCode, 200)
    assert.equal(
      anonymous.headers['x-ratelimit-limit'],
      String(config.auth.globalRateLimit.anonymousMax),
    )
  } finally {
    await app.close()
  }
})
