import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createLogTransport,
  createNoopTransport,
  createTransport,
  renderNotification,
  sanitizeTransportError,
} from '../src/lib/outbox.js'

// قالب‌های اعلان صف: هر شاخهٔ دفاعی با payload واقعیِ ناقص/مرزی آزموده می‌شود
// (توکن غایب، دلیل ناشناخته، یادداشت خالی، hasMore، سن نامعتبر).

test('approved template tolerates a missing tracking token', () => {
  const rendered = renderNotification({
    template: 'request_approved',
    payload: { title: '  ' },
  })
  assert.match(rendered.subject, /درخواست تبلیغ شما/)
  assert.match(rendered.text, /advertise\/status\/\n/)
})

test('rejected template falls back for unknown reason and blank note', () => {
  const rendered = renderNotification({
    template: 'request_rejected',
    payload: { reason: 'unheard-of', note: '   ' },
  })
  assert.match(rendered.text, /دلیل: مشخص نشده/)
  assert.match(rendered.text, /یادداشت بیشتری ثبت نشده است/)
  assert.match(rendered.text, /\/advertise\/status\//)
})

test('rejected template keeps a real reviewer note', () => {
  const rendered = renderNotification({
    template: 'request_rejected',
    payload: { reason: 'other', note: ' متن یادداشت ', publicToken: 'abc' },
  })
  assert.match(rendered.text, /توضیح بازبین: متن یادداشت/)
  assert.match(rendered.text, /abc/)
})

test('needs_info template falls back when note is absent or blank', () => {
  const missing = renderNotification({ template: 'request_needs_info', payload: {} })
  assert.match(missing.text, /لطفاً جزئیات درخواست را کامل کنید/)
  const blank = renderNotification({
    template: 'request_needs_info',
    payload: { note: '   ' },
  })
  assert.match(blank.text, /لطفاً جزئیات درخواست را کامل کنید/)
})

test('listing templates handle missing tokens, kind and reviewer note', () => {
  const approved = renderNotification({
    template: 'listing_approved',
    payload: { kind: 'classified', title: 'آگهی' },
  })
  assert.match(approved.text, /post-ad\/status\/classified\//)

  const rejected = renderNotification({
    template: 'listing_rejected',
    payload: { kind: 'job', reason: 'prohibited', note: 'نکته' },
  })
  assert.match(rejected.text, /post-ad\/status\/job\//)
  assert.match(rejected.text, /توضیح بازبین: نکته/)
})

test('saved_alert_welcome falls back to the generic filter label', () => {
  const rendered = renderNotification({ template: 'saved_alert_welcome', payload: {} })
  assert.match(rendered.subject, /آگهی تازه/)
  assert.match(rendered.text, /هشدار جست‌وجوی شما ثبت شد: آگهی تازه/)
  assert.match(rendered.text, /\/alerts\//)
})

test('manage_link template renders subject and URL, and returns null when URL is missing', () => {
  assert.equal(renderNotification({ template: 'manage_link', payload: {} }), null)
  const rendered = renderNotification({
    template: 'manage_link',
    payload: { manageUrl: 'https://hamvatan.se/post-ad/status/job/tok123' },
  })
  assert.match(rendered.subject, /لینک مدیریت آگهی/)
  assert.match(rendered.text, /https:\/\/hamvatan\.se\/post-ad\/status\/job\/tok123/)
})

test('saved_alert returns null without items and renders the more/fallback variants', () => {
  assert.equal(renderNotification({ template: 'saved_alert', payload: { items: [] } }), null)
  assert.equal(renderNotification({ template: 'saved_alert', payload: {} }), null)

  const rendered = renderNotification({
    template: 'saved_alert',
    payload: {
      hasMore: true,
      items: [{ title: 'آگهی یک', url: 'https://example.test/a' }],
    },
  })
  assert.match(rendered.subject, /^1\+ آگهی تازه — هشدار جست‌وجو$/)
  assert.match(rendered.text, /هشدار «جست‌وجوی شما»/)
  assert.match(rendered.text, /آگهی‌های بیشتری هم منتشر شده/)
})

test('saved_alert without hasMore omits the overflow paragraph', () => {
  const rendered = renderNotification({
    template: 'saved_alert',
    payload: {
      hasMore: false,
      filterLabel: 'ویلا',
      items: [{ title: 'آگهی', url: 'https://example.test/b' }],
    },
  })
  assert.match(rendered.subject, /^1 آگهی تازه — ویلا$/)
  assert.doesNotMatch(rendered.text, /آگهی‌های بیشتری هم منتشر شده/)
})

test('overdue template tolerates missing age and advertiser', () => {
  const missing = renderNotification({ template: 'ad_request_overdue', payload: {} })
  assert.match(missing.text, /برند: نامشخص/)
  assert.match(missing.text, /زمان انتظار: 0 ساعت/)

  const invalid = renderNotification({
    template: 'ad_request_overdue',
    payload: { ageHours: 'soon', advertiserName: 'برند' },
  })
  assert.match(invalid.text, /زمان انتظار: 0 ساعت/)

  const valid = renderNotification({
    template: 'ad_request_overdue',
    payload: { ageHours: 50, advertiserName: 'برند' },
  })
  assert.match(valid.text, /زمان انتظار: 50 ساعت/)
})

test('sanitizeTransportError strips emails and tokens and survives a null error', () => {
  const cleaned = sanitizeTransportError(
    new Error('smtp به user@example.test با شناسه 123e4567-e89b-42d3-a456-426614174000'),
  )
  assert.match(cleaned, /\[email\]/)
  assert.match(cleaned, /\[token\]/)
  assert.equal(sanitizeTransportError(null), 'transport_error')
})

test('transport factories expose the documented names', async () => {
  const calls = []
  const logger = { info: (...args) => calls.push(args) }
  const log = createLogTransport(logger)
  await log.send({ template: 'request_approved' })
  assert.equal(log.name, 'log')
  assert.equal(calls.length, 1)

  const noop = createNoopTransport()
  assert.equal(noop.name, 'noop')
  await noop.send({})

  assert.equal(createTransport({ kind: 'noop' }).name, 'noop')
  assert.throws(() => createTransport({ kind: 'resend' }), /RESEND_API_KEY/)
})
