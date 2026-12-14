import assert from 'node:assert/strict'
import test from 'node:test'
import { csvCell } from '../src/lib/csv.js'
import {
  normalizeEmail,
  sanitizeDisplayName,
  sanitizeHttpUrl,
  sanitizePlainText,
} from '../src/lib/sanitize.js'

// قواعد پاک‌سازی/خنثی‌سازی ورودی: نویسه کنترلی و نامرئی هرگز به دیتابیس، لاگ یا
// خروجی CSV نمی‌رسد. این تست به دیتابیس نیاز ندارد.

test('control, C1 and bidi characters are stripped from plain text', () => {
  assert.equal(sanitizePlainText('a\u0000b\u0085c\u200Bd\u2028e\uFEFF'), 'abcde')
  assert.equal(sanitizePlainText('  متن\u200F  '), 'متن')
})

test('ZWNJ is preserved because it is part of correct Persian spelling', () => {
  assert.equal(sanitizePlainText('می\u200Cروم'), 'می\u200Cروم')
})

test('email normalization removes control/invisible characters and lowercases', () => {
  assert.equal(normalizeEmail(' User\u200B@Example.COM\u0000 '), 'user@example.com')
  assert.equal(normalizeEmail('a\u0085b@example.test'), 'ab@example.test')
})

test('display names lose invisible noise but keep Persian marks and spaces', () => {
  assert.equal(sanitizeDisplayName('  علی\u200E\u200F  رضایی '), 'علی رضایی')
})

test('http urls never keep control characters or whitespace', () => {
  assert.equal(
    sanitizeHttpUrl(' https://example.test/a\u0000b\u0085c '),
    'https://example.test/abc',
  )
})

test('csv cells are quoted and formula injection is neutralized', () => {
  assert.equal(csvCell('hello'), '"hello"')
  assert.equal(csvCell('a"b'), '"a""b"')
  assert.equal(csvCell('=HYPERLINK("http://x")'), `"'=HYPERLINK(""http://x"")"`)
  assert.equal(csvCell('+1'), `"'+1"`)
  assert.equal(csvCell('-1'), `"'-1"`)
  assert.equal(csvCell('@cmd'), `"'@cmd"`)
  // متن معمولی فارسی نباید آپاستروف اضافه بگیرد.
  assert.equal(csvCell('کمپین نوروز'), '"کمپین نوروز"')
})
