import assert from 'node:assert/strict'
import test from 'node:test'
import Fastify from 'fastify'
import { parseTrustProxy, trustsForwardedFor } from '../src/lib/trustProxy.js'

// TRUST_PROXY تعیین می‌کند که IP کلید rate limit از کجا بیاید. اگر «هر XFF را
// باور کن» باشد، مهاجم با هر درخواست یک IP تازه می‌سازد و سقف ورود/2FA/آپلود
// دور زده می‌شود. این تست‌ها قرارداد را قفل می‌کنند.

function ipApp(trustProxy) {
  const app = Fastify({ logger: false, trustProxy })
  app.get('/ip', async (request) => ({ ip: request.ip }))
  return app
}

test('TRUST_PROXY خاموش است مگر صریح تنظیم شود', () => {
  for (const value of [undefined, '', 'false', '0', 'off', 'no', ' OFF ']) {
    assert.equal(parseTrustProxy(value), false)
    assert.equal(trustsForwardedFor(parseTrustProxy(value)), false)
  }
})

test('TRUST_PROXY=true رد می‌شود چون XFF جعلی را باور می‌کند', () => {
  for (const value of ['true', 'TRUE', '1', 'yes', 'on', '*']) {
    assert.throws(() => parseTrustProxy(value), /TRUST_PROXY=true مجاز نیست/)
  }
  // در تولید پیام باید راه خروج بدهد، نه فقط خطا.
  assert.throws(() => parseTrustProxy('true', { isProduction: true }), /loopback/)
})

test('فهرست پروکسی‌های مورد اعتماد پذیرفته و تمیز می‌شود', () => {
  assert.deepEqual(parseTrustProxy('loopback'), ['loopback'])
  assert.deepEqual(parseTrustProxy(' 10.0.0.0/8 , 192.168.10.5 ,, '), ['10.0.0.0/8', '192.168.10.5'])
  assert.deepEqual(parseTrustProxy('2001:db8::/32'), ['2001:db8::/32'])
  assert.equal(trustsForwardedFor(parseTrustProxy('loopback')), true)
})

test('مقدار نامعتبر سرور را بالا نمی‌آورد (fail-closed)', () => {
  for (const value of ['banana', '10.0.0.0/40', '::/200', '10.0.0.1/x']) {
    assert.throws(() => parseTrustProxy(value), /TRUST_PROXY نامعتبر است/)
  }
})

test('با trustProxy خاموش، هدر جعلی X-Forwarded-For نادیده گرفته می‌شود', async () => {
  const app = ipApp(parseTrustProxy('false'))
  try {
    const forged = await app.inject({
      method: 'GET',
      url: '/ip',
      remoteAddress: '198.51.100.23',
      headers: { 'x-forwarded-for': '203.0.113.99' },
    })
    assert.equal(forged.json().ip, '198.51.100.23')
  } finally {
    await app.close()
  }
})

test('با trustProxy=loopback، IP نزدیک‌ترین پروکسی مورد اعتماد ملاک است و IPv4 جعلی سمت چپ دور ریخته می‌شود', async () => {
  const app = ipApp(parseTrustProxy('loopback'))
  try {
    // Nginx با $proxy_add_x_forwarded_for هدر ورودی را append می‌کند: مقدار
    // جعلی مهاجم سمت چپ می‌ماند و IP واقعی سمت راست. فقط سمت راست ملاک است.
    const proxied = await app.inject({
      method: 'GET',
      url: '/ip',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '203.0.113.99, 198.51.100.23' },
    })
    assert.equal(proxied.json().ip, '198.51.100.23')

    // اگر درخواست از آدرسی بیاید که پروکسی مورد اعتماد نیست، هدر را نادیده بگیر.
    const direct = await app.inject({
      method: 'GET',
      url: '/ip',
      remoteAddress: '198.51.100.23',
      headers: { 'x-forwarded-for': '203.0.113.99' },
    })
    assert.equal(direct.json().ip, '198.51.100.23')
  } finally {
    await app.close()
  }
})

test('چند پروکسی داخلی: پرش‌های مورد اعتماد رد می‌شوند و اولین آدرس غیرمورد اعتماد کلاینت است', async () => {
  const app = ipApp(parseTrustProxy('127.0.0.1,10.0.0.0/8'))
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/ip',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '198.51.100.23, 10.1.2.3' },
    })
    assert.equal(res.json().ip, '198.51.100.23')

    // یک پرش داخلی جعلی نمی‌تواند جای کلاینت را بگیرد: سمت راست کلاینت واقعی است.
    const spoofedInternal = await app.inject({
      method: 'GET',
      url: '/ip',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '10.9.9.9, 198.51.100.23' },
    })
    assert.equal(spoofedInternal.json().ip, '198.51.100.23')
  } finally {
    await app.close()
  }
})

test('config مقدار parsed را نگه می‌دارد و buildApp با فهرست پروکسی بالا می‌آید', async () => {
  process.env.TRUST_PROXY = 'loopback'
  const { config } = await import('../src/config.js')
  const { buildApp } = await import('../src/app.js')
  const { closePool } = await import('../src/db/pool.js')
  assert.deepEqual(config.trustProxy, ['loopback'])

  const app = await buildApp({ logger: false })
  try {
    const live = await app.inject({ method: 'GET', url: '/api/health/live' })
    assert.equal(live.statusCode, 200)
  } finally {
    await app.close()
    await closePool()
    delete process.env.TRUST_PROXY
  }
})
