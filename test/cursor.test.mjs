import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeCursor, decodeScoredCursor, encodeCursor } from '../src/lib/cursor.js'

const enc = (...parts) => encodeCursor(parts)

test('valid cursors round-trip, including the null-published sentinel', () => {
  assert.deepEqual(decodeCursor(enc('2026-02-28T10:00:00.000Z', '5')), {
    bucket: 0, createdAt: '2026-02-28T10:00:00.000Z', id: '5',
  })
  assert.equal(decodeCursor(enc('0001-01-01T00:00:00.000Z', '1')).id, '1')
  assert.equal(decodeCursor(enc('1', '2026-02-28T10:00:00Z', '5'), { withBucket: true }).bucket, 1)
  assert.equal(decodeScoredCursor(enc('0.512300', '2024-02-29T10:00:00.000Z', '9')).id, '9')
})

test('impossible calendar dates are invalid_cursor (422), not a Postgres 500', () => {
  for (const at of ['2026-02-31T00:00:00Z', '2026-13-01T00:00:00Z', '2026-04-31T00:00:00Z',
    '2025-02-29T00:00:00Z', '0000-01-01T00:00:00Z', '2026-01-01T24:00:00Z', '2026-01-01T10:60:00Z']) {
    assert.throws(() => decodeCursor(enc(at, '1')), { code: 'invalid_cursor', statusCode: 422 }, at)
    assert.throws(() => decodeScoredCursor(enc('1.0', at, '1')), { code: 'invalid_cursor' }, at)
  }
})

test('garbage, wrong arity and bad ids are invalid_cursor', () => {
  for (const raw of ['', 'x', 'a|b|c|d', '2026-01-01T00:00:00Z|abc', '2026-01-01T00:00:00Z|1;DROP']) {
    assert.throws(() => decodeCursor(encodeCursor([raw])), { code: 'invalid_cursor' })
  }
  assert.throws(() => decodeScoredCursor(enc('1e9', '2026-01-01T00:00:00Z', '1')), { code: 'invalid_cursor' })
})
