import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { decodeCursor, decodeScoredCursor } from '../src/lib/cursor.js'

// پیکربندی و گاردهای استارتاپ فقط با یک پروسه‌ی تازه قابل آزمون‌اند، چون
// config یک‌بار در import خوانده می‌شود. این‌جا رفتار واقعی پروسه سنجیده
// می‌شود، نه mock.

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

function child(script, env) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 30_000,
  })
}

test('an unknown RATE_LIMIT_STORE stops startup with a clear error', () => {
  const result = child("await import('./src/config.js')", { RATE_LIMIT_STORE: 'redis' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /RATE_LIMIT_STORE/)
})

test('production without DATABASE_URL refuses to start', () => {
  const env = { NODE_ENV: 'production', DATABASE_URL: '' }
  const result = child("await import('./src/config.js')", env)
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /DATABASE_URL/)
})

test('news ingest is disabled with 503 when no key is configured', () => {
  const script = `
    const { buildApp } = await import('./src/app.js')
    const { closePool } = await import('./src/db/pool.js')
    const app = await buildApp({ logger: false })
    const response = await app.inject({ method: 'POST', url: '/api/ingest/news', payload: {} })
    console.log(JSON.stringify({ status: response.statusCode, body: response.json() }))
    await app.close()
    await closePool()
  `
  const result = child(script, { NEWS_INGEST_KEY: '', INGEST_KEY: '' })
  assert.equal(result.status, 0, result.stderr)
  const line = result.stdout.trim().split(/\r?\n/).at(-1)
  const parsed = JSON.parse(line)
  assert.equal(parsed.status, 503)
  assert.equal(parsed.body.code, 'ingest_disabled')
})

test('chatbot knowledge validation rejects every corrupt structure', () => {
  const path = new URL('../data/chatbot-knowledge.json', import.meta.url)
  const original = readFileSync(path, 'utf8')
  const valid = JSON.parse(original)

  const cases = [
    ['invalid json', '{'],
    ['missing defaults', {}],
    ['bad greeting', { defaults: { ...valid.defaults, greeting: {} }, entries: valid.entries }],
    ['empty entries', { defaults: valid.defaults, entries: [] }],
    ['entry without id', { defaults: valid.defaults, entries: [{}] }],
    ['entry without keywords', { defaults: valid.defaults, entries: [{ id: 'x', keywords: [] }] }],
    [
      'entry without answers',
      { defaults: valid.defaults, entries: [{ id: 'x', keywords: ['x'], chip: valid.defaults.greeting }] },
    ],
    [
      'invalid live',
      {
        defaults: valid.defaults,
        entries: [
          {
            id: 'x',
            keywords: ['x'],
            answers: valid.defaults.greeting,
            chip: valid.defaults.greeting,
            live: 'nope',
          },
        ],
      },
    ],
    [
      'external link',
      {
        defaults: valid.defaults,
        entries: [
          {
            id: 'x',
            keywords: ['x'],
            answers: valid.defaults.greeting,
            chip: valid.defaults.greeting,
            links: [{ to: 'https://evil.example', labels: valid.defaults.greeting }],
          },
        ],
      },
    ],
  ]

  try {
    for (const [label, value] of cases) {
      writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
      const result = child("await import('./src/lib/chatbot/knowledge.js')", {})
      assert.notEqual(result.status, 0, label)
      assert.match(result.stderr, /چت‌بات/, label)
    }
  } finally {
    writeFileSync(path, original, 'utf8')
  }
})

test('cursor decoders reject values whose string conversion throws', () => {
  const bomb = {
    toString() {
      throw new Error('boom')
    },
  }
  assert.throws(() => decodeCursor(bomb), (error) => error.statusCode === 422)
  assert.throws(() => decodeScoredCursor(bomb), (error) => error.statusCode === 422)
})

