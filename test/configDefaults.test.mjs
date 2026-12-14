import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

// پیش‌فرض‌های config با متغیرهای محیطی غایب/تولیدی آزموده می‌شوند. config در
// زمان import خوانده می‌شود، پس هر سناریو در یک پروسهٔ فرزند اجرا می‌شود
// (c8 پوشش فرزندها را با NODE_V8_COVERAGE جمع می‌کند).

const BACKEND = fileURLToPath(new URL('..', import.meta.url))
// فقط متغیرهای سیستمی لازم برای اجرای پروسهٔ فرزند منتقل می‌شوند؛ بقیهٔ متغیرهای
// config از صفر و فقط با مقادیر همان سناریو ساخته می‌شوند تا نتیجه به .env وابسته نباشد.
const SYSTEM_KEYS = [
  'PATH',
  'Path',
  'SystemRoot',
  'SystemDrive',
  'WINDIR',
  'ComSpec',
  'PATHEXT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'NUMBER_OF_PROCESSORS',
  'OS',
  'HOMEDRIVE',
  'HOMEPATH',
  'NODE_V8_COVERAGE',
]
const BASE_ENV = {}
for (const key of SYSTEM_KEYS) {
  if (process.env[key] !== undefined) BASE_ENV[key] = process.env[key]
}

function load(overrides = {}) {
  const env = { ...BASE_ENV }
  const code = `
    const m = await import('./src/config.js')
    console.log(JSON.stringify(m.config))
  `
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', code],
    { cwd: BACKEND, env: { ...env, ...overrides }, encoding: 'utf8' },
  )
  if (result.status !== 0) return { error: result.stderr || result.stdout }
  return { config: JSON.parse(result.stdout.trim().split('\n').at(-1)) }
}

test('development defaults apply when the environment is empty', () => {
  const { config } = load()
  assert.equal(config.nodeEnv, 'development')
  assert.equal(config.isProduction, false)
  assert.equal(config.port, 3000)
  assert.equal(config.host, '127.0.0.1')
  assert.equal(config.appOrigin, 'http://localhost:5173')
  assert.equal(config.adminOrigin, 'http://localhost:5174')
  assert.equal(config.databaseUrl, 'postgres://postgres:postgres@127.0.0.1:5432/tillsamans')
  assert.equal(config.logLevel, 'debug')
  assert.equal(config.logFile, '')
  assert.equal(config.session.sameSite, 'lax')
  assert.equal(config.ingest.key, '')
  assert.equal(config.notifications.transport, 'log')
  assert.equal(config.session.secureCookie, false)
  assert.ok(config.allowedOrigins.includes('http://localhost:3000'))
  assert.ok(config.uploads.dir.endsWith('uploads'))
})

test('explicit environment values win over every default', () => {
  const { config } = load({
    APP_ORIGIN: 'https://site.test/',
    ADMIN_ORIGIN: 'https://admin.test//',
    HOST: '0.0.0.0',
    LOG_LEVEL: 'warn',
    LOG_FILE: '   ',
    COOKIE_SAME_SITE: 'none',
    UPLOAD_DIR: 'uploads-test',
    NEWS_INGEST_KEY: 'ingest-key',
    OUTBOX_TRANSPORT: 'noop',
    ALLOWED_ORIGINS: 'https://extra.test',
  })
  assert.equal(config.appOrigin, 'https://site.test')
  assert.equal(config.adminOrigin, 'https://admin.test')
  assert.equal(config.host, '0.0.0.0')
  assert.equal(config.logLevel, 'warn')
  assert.equal(config.logFile, '')
  assert.equal(config.session.sameSite, 'none')
  assert.equal(config.ingest.key, 'ingest-key')
  assert.equal(config.notifications.transport, 'noop')
  assert.ok(config.allowedOrigins.includes('https://extra.test'))
  assert.ok(config.uploads.dir.includes('uploads-test'))
})

test('production drops loopback origins and uses the info log level', () => {
  const { config } = load({
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://site_owner:Str0ngProductionPassw0rd!@db.internal:5432/tillsamans',
    APP_ORIGIN: 'https://site.test',
    ADMIN_ORIGIN: 'https://admin.test',
  })
  assert.equal(config.nodeEnv, 'production')
  assert.equal(config.isProduction, true)
  assert.equal(config.logLevel, 'info')
  assert.equal(config.session.secureCookie, true)
  for (const origin of config.allowedOrigins) {
    assert.doesNotMatch(origin, /localhost:3000|127\.0\.0\.1:3000|5180/)
  }
})

test('PORT=0 (random port) refuses to start instead of binding somewhere else', () => {
  // شل ابزارها PORT=0 صادر می‌کند و Node مقدار .env را override نمی‌کند؛ پیش‌تر
  // سرور بی‌صدا روی پورت تصادفی بالا می‌آمد و نشست/مبدأ پنل کار نمی‌کرد.
  const zero = load({ PORT: '0' })
  assert.match(zero.error, /PORT=0 معتبر نیست/)

  const tooBig = load({ PORT: '70000' })
  assert.match(tooBig.error, /PORT=70000 معتبر نیست/)
})

test('production without DATABASE_URL refuses to start', () => {
  const { error } = load({ NODE_ENV: 'production' })
  assert.match(error, /DATABASE_URL تنظیم نشده است/)
})

test('rate limit driver accepts known values and rejects unknown ones', () => {
  const postgres = load({ RATE_LIMIT_STORE: 'postgres', COOKIE_SECURE: '1' })
  assert.equal(postgres.config.session.secureCookie, true)
  assert.equal(postgres.config.rateLimitStore.driver, 'postgres')

  const bogus = load({ RATE_LIMIT_STORE: 'redis' })
  assert.match(bogus.error, /RATE_LIMIT_STORE/)
})
