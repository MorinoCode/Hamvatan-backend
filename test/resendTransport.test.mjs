import assert from 'node:assert/strict'
import test from 'node:test'
import { createResendTransport, createTransport } from '../src/lib/outbox.js'

// transport Resend بدون شبکه تست می‌شود: فقط شکل درخواست و مدیریت خطا مهم است.

function recorder(response = { ok: true, status: 200 }) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return response
  }
  return { calls, fetchImpl }
}

const FROM = 'Hamvatan.se <no-reply@hamvatan.se>'

test('resend transport posts the rendered message to the API', async () => {
  const { calls, fetchImpl } = recorder()
  const transport = createResendTransport({ apiKey: 're_test', from: FROM, fetchImpl })

  assert.equal(transport.name, 'resend')
  await transport.send({ to: 'user@example.test', subject: 'درخواست تأیید شد', text: 'متن پیام' })

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.resend.com/emails')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.authorization, 'Bearer re_test')
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    from: FROM,
    to: 'user@example.test',
    subject: 'درخواست تأیید شد',
    text: 'متن پیام',
  })
})

test('non-2xx responses fail without leaking the recipient', async () => {
  const { fetchImpl } = recorder({ ok: false, status: 422 })
  const transport = createResendTransport({ apiKey: 're_test', from: FROM, fetchImpl })

  await assert.rejects(
    () => transport.send({ to: 'user@example.test', subject: 's', text: 't' }),
    (error) => {
      assert.match(error.message, /resend http 422/)
      assert.ok(!error.message.includes('user@example.test'))
      return true
    },
  )
})

test('missing credentials fail at construction, not per message', () => {
  assert.throws(() => createResendTransport({ from: FROM }), /RESEND_API_KEY/)
  assert.throws(() => createResendTransport({ apiKey: 're_test' }), /MAIL_FROM/)
})

test('unconfigured transports keep the safe defaults', () => {
  assert.equal(createTransport({ kind: 'noop' }).name, 'noop')
  assert.equal(createTransport({ kind: 'log', logger: { info() {} } }).name, 'log')
})
