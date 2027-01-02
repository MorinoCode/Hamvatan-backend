import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { after, before } from 'node:test'
import { buildApp } from '../src/app.js'
import { closePool, query } from '../src/db/pool.js'
import { evaluateAppVersion, invalidateAppConfigCache } from '../src/lib/appVersion.js'

const ORIGIN = 'http://localhost:5173'
const runId = randomUUID().slice(0, 8)
const ADMIN_EMAIL = `wave1-admin-${runId}@example.test`
const MOD_EMAIL = `wave1-mod-${runId}@example.test`
const PASSWORD = 'Wave1Password123!'

let app
let adminCookie
let adminCsrf
let modCookie
let modCsrf

async function signup(email, role) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { displayName: 'آزمون موج اول', email, password: PASSWORD },
  })
  assert.equal(res.statusCode, 201, res.body)
  await query('UPDATE users SET role = $1 WHERE email = $2', [role, email])
  const cookie = res.cookies.find((c) => c.name === 'tillsamans_sid')?.value
  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { origin: ORIGIN },
    cookies: { tillsamans_sid: cookie },
  })
  const csrf = me.cookies.find((c) => c.name === 'tillsamans_csrf')?.value
  return { cookie, csrf }
}

before(async () => {
  app = await buildApp({ logger: false })
  const admin = await signup(ADMIN_EMAIL, 'admin')
  adminCookie = admin.cookie
  adminCsrf = admin.csrf
  const mod = await signup(MOD_EMAIL, 'moderator')
  modCookie = mod.cookie
  modCsrf = mod.csrf
})

after(async () => {
  await query(
    `UPDATE app_config
        SET min_supported_version = '0.1.0',
            latest_version = '0.1.0',
            maintenance = false
      WHERE platform IN ('ios', 'android')`,
  )
  invalidateAppConfigCache()
  await app.close()
  await closePool()
})

test('wave1: moderator can read GET /api/admin/placements for AdRequestsPage modals', async () => {
  const res = await app.inject({
    method: 'GET',
    url: '/api/admin/placements',
    headers: { origin: ORIGIN },
    cookies: { tillsamans_sid: modCookie },
  })
  assert.equal(res.statusCode, 200, res.body)
  const body = res.json()
  assert.ok(Array.isArray(body) && body.length > 0)
})

test('wave1: approveListing emits push_events with real slug, categorySlug, and citySlug', async () => {
  const submit = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { origin: ORIGIN },
    cookies: { tillsamans_sid: adminCookie },
    remoteAddress: '198.51.100.77',
    payload: {
      title: `تست موج یک شغل ${runId}`,
      description: 'توضیحات کامل آزمایشی برای بررسی لینک پوش نوتیفیکیشن تأیید آگهی.',
      categorySlug: 'it',
      citySlug: 'stockholm',
      employmentType: 'full-time',
      companyName: 'شرکت آزمایشی',
      contactEmail: `job-${runId}@example.test`,
    },
  })
  assert.equal(submit.statusCode, 201, submit.body)
  const { id } = submit.json()

  const approve = await app.inject({
    method: 'POST',
    url: `/api/admin/listings/job/${id}/approve`,
    headers: { origin: ORIGIN, 'x-csrf-token': adminCsrf },
    cookies: { tillsamans_sid: adminCookie },
    payload: { durationDays: 30 },
  })
  assert.equal(approve.statusCode, 200, approve.body)

  const { rows: jobRows } = await query('SELECT slug FROM job_ads WHERE id = $1', [id])
  const slug = jobRows[0].slug
  assert.ok(slug && !slug.includes('undefined'))

  const { rows: events } = await query(
    `SELECT target_url, category_slug, city_slug
       FROM push_events
      WHERE entity_type = 'job' AND entity_id = $1 AND trigger_kind = 'approve'`,
    [String(id)],
  )
  assert.equal(events.length, 1)
  assert.equal(events[0].target_url, `/jobs/${slug}`)
  assert.equal(events[0].category_slug, 'it')
  assert.equal(events[0].city_slug, 'stockholm')
})

test('wave1: admin can save /api/media/ad-requests/... imageUrl on ad-request content edit', async () => {
  const created = await app.inject({
    method: 'POST',
    url: '/api/ad-requests',
    headers: { origin: ORIGIN },
    remoteAddress: '198.51.100.78',
    payload: {
      advertiserName: `شرکت تست ${runId}`,
      contactName: 'آزمایش',
      contactEmail: `adv-${runId}@example.test`,
      message: 'درخواست آزمایشی تصویر',
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const reqId = created.json().id

  const imgUrl = `/api/media/ad-requests/${randomUUID()}.webp`
  const edit = await app.inject({
    method: 'PATCH',
    url: `/api/admin/ad-requests/${reqId}/content`,
    headers: { origin: ORIGIN, 'x-csrf-token': modCsrf },
    cookies: { tillsamans_sid: modCookie },
    payload: {
      advertiserName: `شرکت تست ${runId}`,
      contactName: 'آزمایش',
      contactEmail: `adv-${runId}@example.test`,
      placementCode: 'home-hero',
      type: 'banner',
      targetUrl: 'https://example.se',
      imageUrl: imgUrl,
      imageWidth: 1200,
      imageHeight: 400,
      version: 1,
    },
  })
  assert.equal(edit.statusCode, 200, edit.body)
})

test('wave1: non-semver X-App-Version fails closed with force / 426', async () => {
  assert.equal(
    evaluateAppVersion({ maintenance: false, minSupportedVersion: '1.0.0', latestVersion: '1.0.0' }, 'dev-build'),
    'force',
  )
  await query(
    `UPDATE app_config
        SET min_supported_version = '1.0.0', latest_version = '1.0.0', maintenance = false
      WHERE platform = 'ios'`,
  )
  invalidateAppConfigCache()
  const res = await app.inject({
    method: 'GET',
    url: '/api/news?limit=1',
    headers: { 'x-app-platform': 'ios', 'x-app-version': 'dev-build' },
  })
  assert.equal(res.statusCode, 426, res.body)
  assert.equal(res.json().code, 'upgrade_required')
})
