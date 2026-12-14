import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { pickLeastLoadedAssignee, toAssignee } from '../src/lib/assignment.js'
import { collectReadiness, sloAlertReport } from '../src/lib/health.js'
import { writeEagerVariants } from '../src/lib/imageVariants.js'
import {
  recordAdEventSuppressed,
  recordAuditChainCheck,
  recordRateLimited,
  recordSecurityEvent,
  resetMetrics,
  rateLimitedInWindow,
  securityBurstsInWindow,
} from '../src/lib/metrics.js'

// بستن شاخه‌های دفاعیِ توابع خالص و نیمه‌خالص: ورودی‌های ناقص/مرزی که در
// جریان عادی API پیش نمی‌آیند ولی قرارداد تابع صریحاً آن‌ها را می‌پذیرد.
// هیچ ماک یا جایگزینی برای منطق تولیدی استفاده نشده است.
//
// انتخاب ابزار: node:test داخلی + c8@12 (بدون وابستگی تازه). این بک‌اند
// Fastify است و ۷۹ فایل تست موجود با node:test نوشته شده‌اند؛ مهاجرت به
// Vitest یعنی بازنویسی همه‌ی آن‌ها بدون یک درصد کاوریج بیشتر، پس صرفه ندارد.
// آستانه‌ها در package.json روی ۱۰۰ برای هر چهار متریک تنظیم شده‌اند.

test('readiness tolerates an aggregate row with every counter absent', async () => {
  const payload = await collectReadiness({
    runQuery: async () => ({ rows: [] }),
    diskUsage: async () => ({ status: 'ok', usedPercent: 10, freeBytes: 1024 }),
    now: new Date('2026-02-01T00:00:00.000Z'),
  })

  assert.equal(payload.status, 'ok')
  assert.deepEqual(payload.queue, { pending: 0, needsInfo: 0, oldestOpenAgeSeconds: null })
  assert.deepEqual(payload.outbox, { queued: 0, oldestQueuedLagSeconds: null, failed: 0 })
  assert.equal(payload.slo.status, 'ok')
  assert.equal(payload.slo.queues.adRequests.oldestAgeSeconds, null)
})

test('slo alert report invents a timestamp when readiness is missing', () => {
  const report = sloAlertReport(undefined)
  assert.equal(report.status, 'unknown')
  assert.match(report.checkedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(report.queues, null)
  assert.equal(report.alerts[0].code, 'slo_unavailable')
})

test('assignee contracts default a missing open count to zero', () => {
  const assignee = toAssignee({ id: 4, email: 'a@example.test', display_name: 'A', role: 'moderator' }, 3)
  assert.equal(assignee.openAssigned, 0)
  assert.equal(assignee.atCapacity, false)
  assert.equal(assignee.remaining, 3)

  const rows = [{ id: 5 }, { id: 3 }]
  assert.equal(pickLeastLoadedAssignee(rows, 10), rows[1], 'ties break to the smaller id')
  assert.equal(pickLeastLoadedAssignee([{ id: 1, open_assigned: 10 }], 10), null)
})

test('metrics prune old minutes and default missing labels', () => {
  resetMetrics()
  recordRateLimited({ route: '/api/x' })
  recordSecurityEvent({ ipHash: 'hash-a', statusCode: 401 })
  recordAdEventSuppressed({})
  recordAuditChainCheck({ broken: 1, rows: 0 })

  // پنجره‌ای در گذشته: رکوردهای ثبت‌شده «جدیدتر از newest» می‌شوند و رد می‌شوند.
  assert.deepEqual(securityBurstsInWindow({ now: Date.now() - 30 * 60_000 }), [])

  // پنجره‌ای در آینده: همه‌ی دقیقه‌های قدیمی در prune حذف می‌شوند.
  assert.equal(rateLimitedInWindow({ now: Date.now() + 90 * 60_000 }), 0)
})

test('eager variants treat an existing file as already built', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'variant-eeexist-'))
  try {
    const buffer = await sharp({
      create: { width: 40, height: 40, channels: 3, background: '#ffffff' },
    })
      .png()
      .toBuffer()

    const first = await writeEagerVariants(buffer, 'existing.png', 40, { dir })
    assert.ok(first.length > 0)

    const second = await writeEagerVariants(buffer, 'existing.png', 40, { dir })
    assert.deepEqual(second, [], 'EEXIST means the variant already exists')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
