import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeText, tokenMatches, tokenize } from '../src/lib/chatbot/text.js'

test('normalizeText مقدار خالی را به رشتهٔ خالی تبدیل می‌کند', () => {
  assert.equal(normalizeText(), '')
  assert.equal(normalizeText(null), '')
  assert.equal(normalizeText('   '), '')
})

test('normalizeText حروف عربی را فارسی و اعراب را حذف می‌کند', () => {
  assert.equal(normalizeText('علي كريم'), 'علی کریم')
  assert.equal(normalizeText('مدرسهۀ أإآؤ'), 'مدرسهه اااو')
  assert.equal(normalizeText('كَتَابٌ'), 'کتاب')
})

test('normalizeText ارقام فارسی/عربی را ASCII و نویسه‌های نامرئی را حذف می‌کند', () => {
  assert.equal(normalizeText('۱۲۳ ٤٥٦'), '123 456')
  // «آ» عمداً به «ا» نرمال می‌شود تا جست‌وجو شکل‌های مختلف را بگیرد.
  assert.equal(normalizeText('آگهی\u200cها'), 'اگهیها')
  assert.equal(normalizeText('\u200fمتن\u202b پیام\ufeff'), 'متن پیام')
})

test('normalizeText نشانه‌ها را به فاصله تبدیل و فاصله‌های اضافی را جمع می‌کند', () => {
  assert.equal(normalizeText('  آگهی، کار!!  '), 'اگهی کار')
  assert.equal(normalizeText('a-b_c'), 'a b c')
})

test('tokenize برای متن خالی آرایهٔ خالی و برای متن معمولی توکن می‌دهد', () => {
  assert.deepEqual(tokenize(''), [])
  assert.deepEqual(tokenize('  '), [])
  assert.deepEqual(tokenize('آگهی‌های تازه'), ['اگهیهای', 'تازه'])
})

test('tokenMatches تطبیق دقیق، پسوند و شکل کوتاه‌شده را می‌پذیرد', () => {
  assert.equal(tokenMatches('job', 'job'), true)
  assert.equal(tokenMatches('job', 'jobben'), true)
  assert.equal(tokenMatches('jobb', 'job'), false)
  assert.equal(tokenMatches('job', 'jobs'), true)
  assert.equal(tokenMatches('آگهی', 'آگهیها'), true)
  assert.equal(tokenMatches('آگهیها', 'آگهی'), true)
})

test('tokenMatches پیشوندهای کوتاه را برای جلوگیری از تطبیق تصادفی رد می‌کند', () => {
  assert.equal(tokenMatches('ab', 'abcdef'), false)
  assert.equal(tokenMatches('abc', 'abcdef'), true)
  assert.equal(tokenMatches('xyz', 'xy'), false)
  assert.equal(tokenMatches('abcd', 'xy'), false)
})
