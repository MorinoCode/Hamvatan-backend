import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'

const { buildApp } = await import('../src/app.js')
const { config } = await import('../src/config.js')
const { closePool, query } = await import('../src/db/pool.js')
const { recordAudit, verifyAuditChain } = await import('../src/lib/audit.js')
const {
  auditChainStatus,
  collectMetrics,
  evaluateRuntimeAlerts,
  hashClientIp,
  recordAuditChainCheck,
  resetMetrics,
  securityBurstsInWindow,
} = await import('../src/lib/metrics.js')

const ORIGIN = 'http://localhost:5173'
let app
const createdIds = []

async function insertAudit(action) {
  await recordAudit({
    action,
    entityType: 'test_entity',
    entityId: action,
    after: { action, version: 1 },
  })
  const { rows } = await query('SELECT id FROM admin_audit_log WHERE action = $1 ORDER BY id DESC LIMIT 1', [action])
  createdIds.push(rows[0].id)
  return rows[0].id
}

before(async () => {
  app = await buildApp({ logger: false })
})

after(async () => {
  await query('DELETE FROM admin_audit_log WHERE id = ANY($1::bigint[])', [createdIds])
  await app.close()
  await closePool()
})

test('زنجیره‌ی audit برای ردیف‌های تازه سالم است', async () => {
  const first = await insertAudit('chain_test_first')
  const second = await insertAudit('chain_test_second')

  const { rows } = await query(
    'SELECT id, prev_hash, chain_hash FROM admin_audit_log WHERE id = ANY($1::bigint[]) ORDER BY id',
    [[first, second]],
  )
  assert.equal(rows.length, 2)
  assert.match(rows[0].chain_hash, /^[0-9a-f]{64}$/)
  assert.equal(rows[1].prev_hash, rows[0].chain_hash, 'هر ردیف به قبلی زنجیر است')
  assert.notEqual(rows[0].chain_hash, rows[1].chain_hash)

  const { broken } = await verifyAuditChain()
  assert.equal(broken, 0)
})

test('تغییر یا حذف ردیف میانی زنجیره را می‌شکند', async () => {
  const target = createdIds[0]
  await query(
    "UPDATE admin_audit_log SET action = 'chain_test_tampered' WHERE id = $1",
    [target],
  )

  const { broken } = await verifyAuditChain()
  assert.ok(broken >= 1, 'دستکاری ردیف باید دیده شود')

  // بازگرداندن مقدار، زنجیره را دوباره سالم می‌کند (hash خود ردیف درست می‌شود).
  await query(
    "UPDATE admin_audit_log SET action = 'chain_test_first' WHERE id = $1",
    [target],
  )
  assert.equal((await verifyAuditChain()).broken, 0)
})

test('هشدار audit شکسته در هشدارهای زمان اجرا و متریک دیده می‌شود', () => {
  resetMetrics()
  recordAuditChainCheck({ broken: 2, rows: 10, checkedAt: new Date('2026-01-01T00:00:00Z') })
  assert.equal(auditChainStatus().broken, 2)
  assert.ok(collectMetrics().security.auditChain.broken === 2)

  const alert = evaluateRuntimeAlerts().find((item) => item.code === 'audit_chain_broken')
  assert.ok(alert, 'هشدار زنجیره‌ی شکسته صادر شد')
  assert.equal(alert.severity, 'critical')

  resetMetrics()
  assert.equal(auditChainStatus().broken, 0, 'resetMetrics وضعیت زنجیره را پاک می‌کند')
})

test('موج ۴۰۱/۴۰۳/۴۲۹ برای یک IP hash‌شده هشدار می‌دهد و IP خام لو نمی‌رود', async () => {
  resetMetrics()
  const ip = '203.0.113.42'
  const hash = hashClientIp(ip)

  // سه درخواست ۴۰۱ کافی نیست، ولی ۲۰ تا آستانه‌ی پیش‌فرض را رد می‌کند.
  const attempts = Math.max(2, config.metrics.securityBurstPerIp)
  for (let index = 0; index < attempts; index += 1) {
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/admin/team/1',
      headers: { origin: ORIGIN },
      remoteAddress: ip,
      payload: {},
    })
    assert.ok([401, 403].includes(response.statusCode))
  }

  const bursts = securityBurstsInWindow({ windowMinutes: config.metrics.windowMinutes })
  assert.equal(bursts[0].ipHash, hash)
  assert.ok(bursts[0].count >= attempts)
  assert.ok(!JSON.stringify(bursts).includes(ip), 'IP خام در متریک نمی‌آید')

  const alert = evaluateRuntimeAlerts().find((item) => item.code === 'security_probe_burst')
  assert.ok(alert, 'هشدار موج امنیتی صادر شد')
  assert.equal(alert.ipHash, hash)
})
