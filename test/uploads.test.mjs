import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { closePool } from '../src/db/pool.js'
import { collectReadiness, sloAlertReport } from '../src/lib/health.js'
import {
  collectDiskUsage,
  listStoredUploads,
  referencedUploadFiles,
  runUploadGc,
  selectOrphanUploads,
  storedFileNameFromUrl,
} from '../src/lib/uploads.js'

// چرخه‌ی عمر آپلودها: فقط تصویرهای بی‌ارجاع و قدیمی پاک می‌شوند، فایل تازه یا
// ارجاع‌دار دست نمی‌خورد و هشدار دیسک در گزارش SLO ظاهر می‌شود.

const runId = randomUUID().slice(0, 8)
const hour = 60 * 60 * 1000

function storedName() {
  return `${randomUUID()}.png`
}

test('URL ذخیره‌شده فقط برای نام فایل UUID معتبر شناخته می‌شود', () => {
  const name = storedName()
  assert.equal(storedFileNameFromUrl(`/api/media/ads/${name}`), name)
  assert.equal(storedFileNameFromUrl(`/api/media/news/${name}?v=2`), name)
  assert.equal(storedFileNameFromUrl('/api/media/ads/../../etc/passwd'), null)
  assert.equal(storedFileNameFromUrl('/api/media/ads/not-a-uuid.png'), null)
  assert.equal(storedFileNameFromUrl(null), null)
})

test('فایل ارجاع‌دار یا تازه‌تر از مهلت، بی‌ارجاع حساب نمی‌شود', () => {
  const now = Date.parse('2026-01-10T00:00:00Z')
  const files = [
    { name: 'a.png', size: 10, mtimeMs: now - 48 * hour },
    { name: 'b.png', size: 10, mtimeMs: now - 48 * hour },
    { name: 'c.png', size: 10, mtimeMs: now - 1 * hour },
  ]
  const orphans = selectOrphanUploads(files, new Set(['b.png']), { minAgeMs: 24 * hour, now })
  assert.deepEqual(
    orphans.map((file) => file.name),
    ['a.png'],
  )

  // مهلت صفر یعنی بدون grace period (برای ابزارهای دستی).
  assert.equal(selectOrphanUploads(files, new Set(), { minAgeMs: 0, now }).length, 3)
})

test('GC فقط تصویرهای بی‌ارجاع و قدیمی را پاک می‌کند و سقف هر اجرا را رعایت می‌کند', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), `tillsamans-uploads-${runId}-`))
  const old = new Date(Date.now() - 48 * hour)
  const referencedName = storedName()
  const orphanNames = [storedName(), storedName()]
  const youngName = storedName()

  try {
    for (const name of [referencedName, ...orphanNames, youngName]) {
      await writeFile(path.join(dir, name), 'x')
      if (name !== youngName) await utimes(path.join(dir, name), old, old)
    }
    await writeFile(path.join(dir, 'not-an-upload.txt'), 'keep me')

    const runQuery = async () => ({ rows: [{ url: `/api/media/ads/${referencedName}` }] })

    const dryRun = await runUploadGc({
      dir,
      runQuery,
      minAgeMs: 24 * hour,
      maxDeletes: 0,
      logger: { info() {}, warn() {} },
    })
    assert.equal(dryRun.scanned, 4, 'فایل غیر-UUID شمرده نمی‌شود')
    assert.equal(dryRun.orphans, 2)
    assert.equal(dryRun.removed, 0)
    assert.equal((await readdir(dir)).length, 5)

    const first = await runUploadGc({
      dir,
      runQuery,
      minAgeMs: 24 * hour,
      maxDeletes: 1,
      logger: { info() {}, warn() {} },
    })
    assert.equal(first.removed, 1)
    assert.equal(first.pending, 1, 'بقیه به اجرای بعدی می‌ماند')

    const second = await runUploadGc({
      dir,
      runQuery,
      minAgeMs: 24 * hour,
      maxDeletes: 10,
      logger: { info() {}, warn() {} },
    })
    assert.equal(second.removed, 1)

    const left = (await readdir(dir)).sort()
    assert.deepEqual(left, [referencedName, youngName, 'not-an-upload.txt'].sort())
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('پوشه‌ی ناموجود خطا نمی‌دهد و فهرست خالی برمی‌گرداند', async () => {
  const dir = path.join(tmpdir(), `tillsams-none-${runId}`)
  assert.deepEqual(await listStoredUploads(dir), [])
})

test('وضعیت دیسک درصد مصرف را می‌دهد و آستانه را رعایت می‌کند', async () => {
  const strict = await collectDiskUsage({ alertPercent: 0 })
  assert.equal(strict.status, 'low')
  assert.equal(typeof strict.usedPercent, 'number')
  assert.ok(strict.usedPercent >= 0 && strict.usedPercent <= 100)

  const lenient = await collectDiskUsage({ alertPercent: 100 })
  assert.equal(lenient.status, 'ok')
  assert.ok(lenient.freeBytes >= 0)
})

test('خطای statfs به «نامعلوم» تبدیل می‌شود، نه هشدار دروغین', async () => {
  const usage = await collectDiskUsage({
    statfs: async () => {
      throw Object.assign(new Error('not supported'), { code: 'ENOSYS' })
    },
  })
  assert.deepEqual(usage, { status: 'unknown', usedPercent: null, freeBytes: null, alertPercent: 90 })
})

test('readiness وضعیت دیسک را دارد و دیسک پر در گزارش SLO هشدار می‌دهد', async () => {
  const readiness = await collectReadiness()
  assert.equal(readiness.status, 'ok')
  assert.ok(['ok', 'low', 'unknown'].includes(readiness.disk.status))
  assert.equal(typeof readiness.disk.alertPercent, 'number')

  const report = sloAlertReport({
    status: 'ok',
    checkedAt: '2026-01-01T00:00:00.000Z',
    slo: { status: 'ok', queues: {}, alerts: [] },
    disk: { status: 'low', usedPercent: 96.5, freeBytes: 1024, alertPercent: 90 },
  })
  assert.equal(report.status, 'alert')
  const alert = report.alerts.find((item) => item.code === 'disk_space_low')
  assert.ok(alert)
  assert.equal(alert.severity, 'critical')
  assert.equal(alert.usedPercent, 96.5)

  const healthy = sloAlertReport({
    status: 'ok',
    checkedAt: '2026-01-01T00:00:00.000Z',
    slo: { status: 'ok', queues: {}, alerts: [] },
    disk: { status: 'ok', usedPercent: 10, freeBytes: 10_000, alertPercent: 90 },
  })
  assert.equal(healthy.status, 'ok')
  assert.deepEqual(healthy.alerts, [])
})

test('ارجاع‌های تصویر از دیتابیس خوانده می‌شوند', async () => {
  const referenced = await referencedUploadFiles()
  assert.ok(referenced instanceof Set)
})

test('GC نسخه‌های variant یتیم (بدون فایل اصلی) را هم پاک می‌کند', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), `tillsamans-orphan-variants-${runId}-`))
  const old = new Date(Date.now() - 48 * hour)
  const orphanBase = randomUUID()
  const referencedBase = randomUUID()
  const orphanVariant = `${orphanBase}-640.webp`
  const orphanAvif = `${orphanBase}-640.avif`
  const refVariant = `${referencedBase}-640.webp`

  try {
    for (const name of [orphanVariant, orphanAvif, refVariant]) {
      await writeFile(path.join(dir, name), 'variant-data')
      await utimes(path.join(dir, name), old, old)
    }

    const runQuery = async () => ({ rows: [{ url: `/api/media/news/${referencedBase}.webp` }] })
    const res = await runUploadGc({
      dir,
      runQuery,
      minAgeMs: 24 * hour,
      maxDeletes: 10,
      logger: { info() {}, warn() {} },
    })
    assert.ok(res.freedBytes > 0)
    const remaining = await readdir(dir)
    assert.deepEqual(remaining, [refVariant])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test.after(async () => {
  await closePool()
})
