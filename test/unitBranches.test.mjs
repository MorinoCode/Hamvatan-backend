import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  ensureVariant,
  planVariant,
  splitStoredName,
  storedImageWidth,
  variantFileName,
  variantWidths,
  writeEagerVariants,
} from '../src/lib/imageVariants.js'
import { managedListingResponse } from '../src/lib/listingManagement.js'
import {
  hashClientIp,
  metricsTokenMatches,
  prometheusText,
  recordRateLimited,
  recordRequest,
  resetMetrics,
} from '../src/lib/metrics.js'
import { toAdminClassified, toAdminJob, toJobItem } from '../src/lib/serialize.js'

// شاخه‌های دفاعی مبدل‌ها و کمک‌تابع‌های تصویر که با ردیف‌های ناقص/ورودی نامعتبر
// فعال می‌شوند؛ همه روی همان توابع تولیدی و بدون mock اجرا می‌شوند.

test('metrics helpers accept missing labels and a sparse snapshot', () => {
  resetMetrics()
  recordRequest({ method: undefined, route: undefined, statusCode: undefined, durationMs: Number.NaN })
  recordRateLimited({})
  assert.equal(hashClientIp(undefined), hashClientIp('unknown'))
  assert.equal(metricsTokenMatches(undefined, undefined), false)
  assert.equal(metricsTokenMatches('short', 'longer'), false)
  assert.equal(metricsTokenMatches('same', 'same'), true)

  for (let index = 0; index < 210; index += 1) {
    recordRequest({ method: 'GET', route: `/route-${index}`, statusCode: 200, durationMs: index })
  }
  recordRequest({ method: 'GET', route: '/overflow', statusCode: 200, durationMs: 1 })

  const text = prometheusText(
    { requests: [], latency: [], rateLimited: [], window: { minutes: 5, rateLimited: 0 } },
    { pool: {} },
  )
  assert.match(text, /tillsamans_audit_chain_broken 0/)
  assert.match(text, /tillsamans_db_pool_connections\{state="total"\} 0/)
  assert.match(text, /tillsamans_db_pool_connections\{state="idle"\} 0/)
  assert.match(text, /tillsamans_db_pool_connections\{state="waiting"\} 0/)
})

test('imageVariant helpers reject invalid names, widths and formats', async () => {
  assert.equal(splitStoredName('no-extension'), null)
  assert.equal(splitStoredName('.hidden'), null)
  assert.equal(variantFileName('image.PNG', 640, 'webp'), 'image-640.webp')
  assert.throws(() => variantFileName('no-extension', 640, 'webp'), /invalid stored file name/)
  assert.deepEqual(variantWidths(Number.NaN), [])
  assert.deepEqual(variantWidths(0), [])
  assert.equal(planVariant(10, 800), null)
  assert.equal(planVariant(9000, 800), null)
  assert.equal(planVariant(999, 800), null)

  const dir = await mkdtemp(path.join(tmpdir(), 'unit-variant-'))
  try {
    await assert.rejects(ensureVariant('missing.png', 640, 'webp', { dir }), /Input file is missing|source image not readable/)
    await assert.rejects(ensureVariant('missing.png', 640, 'gif', { dir }), /unsupported variant format/)
    await assert.rejects(storedImageWidth('missing.png', { dir }), /Input file is missing/)
    const written = await writeEagerVariants(Buffer.from('not-an-image'), 'name.png', 0, { dir })
    assert.deepEqual(written, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('admin serializers tolerate every optional column being absent', () => {
  const classified = toAdminClassified({
    id: 7,
    slug: 'classified-7',
    title: 'Sponsored',
    category_slug: 'services',
    price_type: 'contact',
    status: 'active',
  })
  assert.equal(classified.description, '')
  assert.equal(classified.categoryLabel, '')
  assert.equal(classified.citySlug, null)
  assert.equal(classified.cityLabel, '')
  assert.equal(classified.priceAmount, null)
  assert.equal(classified.currency, 'SEK')
  assert.equal(classified.contactName, '')
  assert.equal(classified.contactEmail, '')
  assert.equal(classified.contactPhone, '')

  const job = toAdminJob({
    id: 8,
    slug: 'job-8',
    title: 'Role',
    description: 'Body',
    category_slug: 'tech',
    employment_type: 'unknown_type',
    status: 'active',
  })
  assert.equal(job.citySlug, null)
  assert.equal(job.employmentType, 'unknown_type')
  assert.equal(job.companyName, '')
  assert.equal(job.contactEmail, '')
  assert.equal(job.salaryCurrency, 'SEK')

  const publicJob = toJobItem(
    {
      id: 9,
      slug: 'job-9',
      title: 'Role',
      description: 'Body',
      category_slug: 'tech',
      employment_type: 'full_time',
      company_name: null,
      city_slug: null,
      salary_currency: null,
      salary_amount: null,
      salary_min: null,
      salary_max: null,
      published_at: null,
    },
    { withContact: true },
  )
  assert.equal(publicJob.type, 'full-time')
  assert.equal(publicJob.company, '—')
  assert.equal(publicJob.salary, undefined)
})

test('managed listing responses keep empty strings for missing optional fields', () => {
  const job = managedListingResponse(
    {
      id: 1,
      public_token: 'token',
      title: 'Job',
      description: 'Body',
      category_slug: 'cat',
      category_label: null,
      employment_type: 'full_time',
      status: 'active',
      user_id: 1,
      created_at: new Date(),
      expires_at: null,
    },
    'job',
  )
  assert.equal(job.content.citySlug, '')
  assert.equal(job.content.companyName, '')
  assert.equal(job.content.contactEmail, '')
  assert.equal(job.categoryLabel, '')

  const classified = managedListingResponse(
    {
      id: 2,
      public_token: 'token2',
      title: 'Classified',
      description: 'Body',
      category_slug: 'cat',
      status: 'active',
      user_id: 1,
      created_at: new Date(),
      expires_at: null,
      price_amount: null,
      currency: null,
    },
    'classified',
  )
  assert.equal(classified.content.currency, 'SEK')
  assert.equal(classified.content.contactName, '')
  assert.equal(classified.content.contactEmail, '')
  assert.equal(classified.content.priceAmount, null)
  assert.equal(classified.canRenew, true)
})
