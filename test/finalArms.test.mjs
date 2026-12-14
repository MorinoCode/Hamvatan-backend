import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query, withTransaction } from '../src/db/pool.js'
import { ctrPercent } from '../src/lib/adMetrics.js'
import { remindStaleAdRequests } from '../src/lib/adReminders.js'
import { promoteAdWaitlist } from '../src/lib/adWaitlist.js'
import { answerChat } from '../src/lib/chatbot/answer.js'
import { truncateLabel } from '../src/lib/chatbot/text.js'
import { maskedIpv6, normalizeAddressForRateLimit } from '../src/lib/rateLimitKey.js'
import { createShutdown } from '../src/lib/shutdown.js'
import { ReportTimeoutError, withReportTransaction } from '../src/lib/reportGuard.js'

// آخرین armهای باز: مسیرهای «ردیف بین دو کوئری حذف شد» با تریگر واقعی،
// آزادسازی اتصال با release پرتاب‌کننده، خاموشی دوباره، و دادهٔ قطعی برای
// یادآوری SLA/صف انتظار.

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const PASSWORD = 'FinalArms12345'
const quiet = { info() {}, warn() {}, error() {} }

let app
let adminCookie

function cookieOf(response) {
  const raw = response.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw).split(';')[0]
}

async function api(method, url, { body, cookie = adminCookie } = {}) {
  const response = await app.inject({
    method,
    url: url.startsWith('/api/') ? url : `/api${url}`,
    headers: {
      origin: ORIGIN,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    remoteAddress: '203.0.113.77',
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  })
  let parsed = null
  try {
    parsed = response.json()
  } catch {
    parsed = null
  }
  return { status: response.statusCode, body: parsed, text: response.body }
}

before(async () => {
  app = await buildApp({ logger: false })
  const email = `final-${runId}@example.test`
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    remoteAddress: '203.0.113.78',
    payload: { displayName: 'Final Arms', email, password: PASSWORD },
  })
  assert.equal(signup.statusCode, 201, signup.body)
  await query("UPDATE users SET role = 'admin' WHERE email = $1", [email])
  adminCookie = cookieOf(signup)
})

after(async () => {
  await app.close()
  await closePool()
})

test('click-through rate is zero for an empty window and fractional otherwise', () => {
  assert.equal(ctrPercent(0, 0), 0)
  assert.equal(ctrPercent(0, 7), 0)
  assert.equal(ctrPercent(4, 1), 0.25)
  assert.equal(ctrPercent(3, 2), 2 / 3)
})

test('a second shutdown signal is ignored and the first still exits once', async () => {
  const calls = []
  const deps = {
    app: {
      close: async () => {
        calls.push('close')
      },
    },
    scheduler: {
      stop: async () => {
        calls.push('stop')
      },
    },
    closePool: async () => {
      calls.push('pool')
    },
    exit: (code) => calls.push(`exit:${code}`),
    log: quiet,
  }
  const shutdown = createShutdown(deps)

  // دو سیگنال پشت‌سرهم: دومی باید بی‌صدا برگردد و کارها را تکرار نکند.
  await Promise.all([shutdown('SIGINT'), shutdown('SIGTERM')])
  await shutdown('SIGINT')

  assert.deepEqual(calls.sort(), ['close', 'exit:0', 'pool', 'stop'])
})

test('shutdown still exits when closing the app throws', async () => {
  const calls = []
  const shutdown = createShutdown({
    app: {
      close: async () => {
        calls.push('close')
        throw new Error('close failed')
      },
    },
    scheduler: { stop: async () => calls.push('stop') },
    closePool: async () => calls.push('pool'),
    exit: (code) => calls.push(`exit:${code}`),
    log: quiet,
  })

  await assert.rejects(shutdown('SIGTERM'), /close failed/)
  assert.ok(calls.includes('exit:0'))
  assert.ok(!calls.includes('pool'))
})

test('transaction release failures never hide the result or the original error', async () => {
  const released = []
  const client = {
    query: async () => ({ rows: [] }),
    release: () => {
      released.push('release')
      throw new Error('release exploded')
    },
  }

  const result = await withTransaction(async () => 'done', { connect: async () => client })
  assert.equal(result, 'done')
  assert.equal(released.length, 1)

  await assert.rejects(
    withTransaction(async () => {
      throw new Error('handler failed')
    }, { connect: async () => client }),
    /handler failed/,
  )
  assert.equal(released.length, 2)
})

test('report transactions keep results and timeouts when release throws', async () => {
  const makeClient = () => ({
    query: async (sql) => {
      if (sql === 'CANCEL') throw Object.assign(new Error('canceled'), { code: '57014' })
      return { rows: [] }
    },
    release: () => {
      throw new Error('release exploded')
    },
  })

  assert.equal(
    await withReportTransaction({ connect: async () => makeClient() }, async () => 'report'),
    'report',
  )

  await assert.rejects(
    withReportTransaction(
      { connect: async () => makeClient() },
      (client) => client.query('CANCEL'),
    ),
    ReportTimeoutError,
  )
})

test('stale ad reminders stop when the team is empty', async () => {
  const queries = []
  const result = await remindStaleAdRequests({
    logger: quiet,
    runQuery: async (sql) => {
      queries.push(sql)
      if (sql.includes('FROM ad_requests')) {
        return {
          rows: [
            {
              id: 1,
              title: 'آگهی کهنه',
              advertiser_name: 'آزمون',
              created_at: new Date('2026-01-01T00:00:00Z'),
              age_hours: 72,
            },
          ],
        }
      }
      if (sql.includes('FROM users')) return { rows: [] }
      return { rows: [] }
    },
  })

  assert.deepEqual(result, { reminded: 0, recipients: 0 })
  assert.equal(queries.length, 2)

  const empty = await remindStaleAdRequests({
    logger: quiet,
    runQuery: async () => ({ rows: [] }),
  })
  assert.deepEqual(empty, { reminded: 0 })
})

test('waitlist promotion skips a full placement and activates a free one', async () => {
  const candidate = {
    id: 11,
    creative_id: 22,
    placement_id: 33,
    campaign_id: 44,
    starts_at: new Date('2026-01-01T00:00:00Z'),
    ends_at: new Date('2026-02-01T00:00:00Z'),
  }

  const run = async (usage) => {
    const statements = []
    const result = await promoteAdWaitlist({
      logger: quiet,
      runQuery: async () => ({ rows: [candidate] }),
      withTx: async (work) =>
        work({
          query: async (sql) => {
            statements.push(sql)
            if (sql.includes('SELECT p.max_items')) return { rows: [usage] }
            if (sql.includes('UPDATE ad_placement_waitlist')) return { rows: [{ id: candidate.id }] }
            return { rows: [] }
          },
        }),
    })
    return { result, statements }
  }

  const full = await run({ max_items: 0, booked: 0 })
  assert.equal(full.result.activated, 0)
  assert.ok(!full.statements.some((sql) => sql.includes('INSERT INTO ad_creative_placements')))

  const free = await run({ max_items: 2, booked: 1 })
  assert.equal(free.result.activated, 1)
  assert.ok(free.statements.some((sql) => sql.includes('INSERT INTO ad_creative_placements')))
  assert.ok(free.statements.some((sql) => sql.includes('UPDATE ad_placement_waitlist')))
})

test('waitlist promotion never places a creative whose queue row was already taken', async () => {
  const statements = []
  const result = await promoteAdWaitlist({
    logger: quiet,
    runQuery: async () => ({ rows: [{ id: 1, creative_id: 2, placement_id: 3, campaign_id: 4 }] }),
    withTx: async (work) =>
      work({
        query: async (sql) => {
          statements.push(sql)
          if (sql.includes('SELECT p.max_items')) return { rows: [{ max_items: 2, booked: 0 }] }
          return { rows: [] }
        },
      }),
  })
  assert.equal(result.activated, 0)
  assert.ok(!statements.some((sql) => sql.includes('INSERT INTO ad_creative_placements')))
})

test('stale ad reminders enqueue nothing for a request another run already claimed', async () => {
  const txStatements = []
  const result = await remindStaleAdRequests({
    logger: quiet,
    runQuery: async (sql) => {
      if (sql.includes('FROM ad_requests')) return { rows: [{ id: 1, title: 't', age_hours: 72 }] }
      if (sql.includes('FROM users')) return { rows: [{ email: 'team@example.test' }] }
      return { rows: [] }
    },
    withTx: async (work) =>
      work({
        query: async (sql) => {
          txStatements.push(sql)
          return { rows: [] }
        },
      }),
  })
  assert.deepEqual(result, { reminded: 0, recipients: 1 })
  assert.ok(!txStatements.some((sql) => sql.includes('INSERT INTO notification_outbox')))
})

test('ipv6 masking falls back for unparseable input and masks a /64 otherwise', () => {
  assert.equal(maskedIpv6('not-an-ip'), 'not-an-ip')
  assert.equal(maskedIpv6('2001:DB8:1:2:3:4:5:6'), '2001:db8:1:2:0:0:0:0')
  assert.equal(maskedIpv6('::ffff:203.0.113.9'), '203.0.113.9')
  assert.equal(normalizeAddressForRateLimit('2001:db8::1'), '2001:db8:0:0:0:0:0:0')
  assert.equal(normalizeAddressForRateLimit('2001:db8::1', { prefixBits: 32 }), '2001:db8:0:0:0:0:0:0')
})

test('link labels shorter than the cap stay intact and long ones are sliced', () => {
  assert.equal(truncateLabel('کوتاه'), 'کوتاه')
  const long = 'x'.repeat(120)
  const cut = truncateLabel(long)
  // نتیجه هرگز از سقف (۸۰) رد نمی‌شود: ۷۷ نویسه + «…».
  assert.equal(cut.length, 78)
  assert.ok(cut.startsWith('x'.repeat(77)))
  assert.ok(cut.endsWith('…'))
})

test('an off-topic message with a strong knowledge match still gets an answer', async () => {
  const result = await answerChat('weather in stockholm and jobs')
  assert.equal(result.refused, false)
  assert.equal(typeof result.reply, 'string')
  for (const link of result.links ?? []) assert.ok(link.label.length <= 80)
})

test('a deleted ad request between write and reload answers 404', async () => {
  const { rows } = await query(
    `INSERT INTO ad_requests (advertiser_name, contact_name, contact_email, title)
     VALUES ('Final Arms', 'آزمون', $1, 'درخواست آزمون')
     RETURNING id, version`,
    [`final-${runId}@example.test`],
  )
  const id = rows[0].id
  const version = Number(rows[0].version)
  const trigger = `final_del_request_${runId.replaceAll('-', '_')}`

  await query(
    `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       DELETE FROM ad_requests WHERE id = NEW.id;
       RETURN NULL;
     END $$`,
  )
  await query(
    `CREATE TRIGGER ${trigger} AFTER UPDATE ON ad_requests
       FOR EACH ROW WHEN (NEW.id = ${id}) EXECUTE FUNCTION ${trigger}()`,
  )

  try {
    const response = await api('PATCH', `/admin/ad-requests/${id}/meta`, {
      body: { version, internalNote: 'یادداشت آزمون' },
    })
    assert.equal(response.status, 404, JSON.stringify(response.body))
    assert.equal(response.body.code, 'not_found')
  } finally {
    await query(`DROP TRIGGER IF EXISTS ${trigger} ON ad_requests`)
    await query(`DROP FUNCTION IF EXISTS ${trigger}()`)
    await query('DELETE FROM ad_requests WHERE id = $1', [id])
  }
})

test('a listing deleted during approval answers 404 instead of a stale object', async () => {
  const { rows: categories } = await query('SELECT id FROM job_categories ORDER BY id LIMIT 1')
  assert.ok(categories[0], 'دستهٔ کاری در seed لازم است')
  const slug = `final-job-${runId}`
  const { rows } = await query(
    `INSERT INTO job_ads (slug, company_name, category_id, title, description, contact_email)
     VALUES ($1, 'Final Arms AB', $2, 'آگهی آزمون', 'توضیح کافی برای آگهی آزمون.', $3)
     RETURNING id`,
    [slug, categories[0].id, `final-job-${runId}@example.test`],
  )
  const id = rows[0].id
  const trigger = `final_del_listing_${runId.replaceAll('-', '_')}`

  await query(
    `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       DELETE FROM job_ads WHERE id = NEW.id;
       RETURN NULL;
     END $$`,
  )
  await query(
    `CREATE TRIGGER ${trigger} AFTER UPDATE ON job_ads
       FOR EACH ROW WHEN (NEW.id = ${id}) EXECUTE FUNCTION ${trigger}()`,
  )

  try {
    const response = await api('POST', `/admin/listings/job/${id}/approve`, {
      body: { durationDays: 30 },
    })
    assert.equal(response.status, 404, JSON.stringify(response.body))
    assert.equal(response.body.code, 'not_found')
  } finally {
    await query(`DROP TRIGGER IF EXISTS ${trigger} ON job_ads`)
    await query(`DROP FUNCTION IF EXISTS ${trigger}()`)
    await query('DELETE FROM job_ads WHERE id = $1', [id])
  }
})
