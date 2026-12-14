import assert from 'node:assert/strict'
import test from 'node:test'
import {
  PUBLIC_DEFAULT_PAGE_SIZE,
  PUBLIC_PAGE_SIZES,
  clampPage,
  pageCount,
  popListCursor,
  pushListCursor,
  readListUrlState,
  resetListPaging,
  writeListLimit,
  writeListPage,
} from '../../shared/listUrlState.ts'

const offsetOptions = { mode: 'offset' }
const cursorOptions = { mode: 'cursor' }

test('offset mode reads page and limit with sane defaults', () => {
  assert.deepEqual(readListUrlState(''), {
    mode: 'offset',
    limit: 20,
    page: 1,
    offset: 0,
    cursor: null,
    trail: [],
    hasPrevious: false,
  })

  const state = readListUrlState('?page=3&limit=50', offsetOptions)
  assert.equal(state.page, 3)
  assert.equal(state.limit, 50)
  assert.equal(state.offset, 100)
  assert.equal(state.hasPrevious, true)
})

test('invalid page, limit and cursor values fall back instead of breaking', () => {
  for (const query of ['?limit=13', '?limit=1000', '?limit=abc', '?limit=0']) {
    assert.equal(readListUrlState(query, offsetOptions).limit, 20, query)
  }
  for (const query of ['?page=0', '?page=-2', '?page=abc', '?page=2.5']) {
    assert.equal(readListUrlState(query, offsetOptions).page, 1, query)
  }

  const cursorState = readListUrlState('?cursor=%3Cscript%3E&trail=%3Cimg%3E~ok_1', cursorOptions)
  assert.equal(cursorState.cursor, null)
  assert.deepEqual(cursorState.trail, ['ok_1'])
})

test('page writes keep the URL clean and accept a prefixed list', () => {
  assert.equal(writeListPage('?page=3&limit=50', 1, offsetOptions).toString(), 'limit=50')
  assert.equal(writeListPage('', 4, offsetOptions).get('page'), '4')

  const prefixed = readListUrlState('?campaignPage=2&campaignLimit=100', {
    mode: 'offset',
    prefix: 'campaign',
  })
  assert.equal(prefixed.page, 2)
  assert.equal(prefixed.limit, 100)
  assert.equal(prefixed.offset, 100)
})

test('changing the page size returns to the first page in both modes', () => {
  const offsetReset = writeListLimit('?page=3&limit=50', 20, offsetOptions)
  assert.equal(offsetReset.toString(), '')

  const cursorReset = writeListLimit('?cursor=abc&trail=xyz~abc', 50, cursorOptions)
  assert.equal(cursorReset.toString(), 'limit=50')
})

test('filters reset paging but keep the page size', () => {
  assert.equal(resetListPaging('?page=3&limit=50', offsetOptions).toString(), 'limit=50')
  assert.equal(resetListPaging('?cursor=abc&trail=xyz&limit=100', cursorOptions).toString(), 'limit=100')
  assert.equal(resetListPaging('?campaignCursor=abc&limit=50', { mode: 'cursor', prefix: 'campaign' }).toString(), 'limit=50')
})

test('cursor mode walks forward and back through the URL trail', () => {
  const first = readListUrlState('?limit=50', cursorOptions)
  assert.equal(first.page, 1)
  assert.equal(first.hasPrevious, false)
  assert.equal(first.cursor, null)

  const second = pushListCursor('?limit=50', 'cur_b', cursorOptions)
  const secondState = readListUrlState(second, cursorOptions)
  assert.equal(secondState.cursor, 'cur_b')
  // وجود cursor یعنی دست‌کم صفحهٔ ۲، حتی بدون trail (لینک مستقیم).
  assert.equal(secondState.page, 2)
  assert.equal(secondState.hasPrevious, true)

  const third = pushListCursor(second, 'cur_c', cursorOptions)
  const thirdState = readListUrlState(third, cursorOptions)
  assert.equal(thirdState.cursor, 'cur_c')
  assert.deepEqual(thirdState.trail, ['cur_b'])
  assert.equal(thirdState.page, 3)

  const back = popListCursor(third, cursorOptions)
  const backState = readListUrlState(back, cursorOptions)
  assert.equal(backState.cursor, 'cur_b')
  assert.deepEqual(backState.trail, [])
  assert.equal(backState.page, 2)

  const firstAgain = popListCursor(back, cursorOptions)
  assert.equal(firstAgain.toString(), 'limit=50')
  assert.equal(readListUrlState(firstAgain, cursorOptions).hasPrevious, false)
})

test('a cursor page survives a reload without losing its position', () => {
  const second = pushListCursor('', 'cur_b', cursorOptions)
  const third = pushListCursor(second, 'cur_c', cursorOptions)
  // آدرس اشتراکی/رفرش: همان پارامترها دوباره خوانده می‌شوند.
  const restored = readListUrlState(`?${third.toString()}`, cursorOptions)
  assert.equal(restored.cursor, 'cur_c')
  assert.deepEqual(restored.trail, ['cur_b'])
  assert.equal(restored.page, 3)
})

test('pageCount and clampPage keep out-of-range pages inside the list', () => {
  assert.equal(pageCount(0, 20), 1)
  assert.equal(pageCount(20, 20), 1)
  assert.equal(pageCount(21, 20), 2)
  assert.equal(pageCount(100, 50), 2)
  assert.equal(pageCount(101, 50), 3)
  assert.equal(pageCount(45, 0), 45, 'limit نامعتبر به ۱ فروکاسته می‌شود')
  assert.equal(pageCount(Number.NaN, 20), 1)

  assert.equal(clampPage(3, 45, 20), 3)
  assert.equal(clampPage(9, 45, 20), 3)
  assert.equal(clampPage(0, 45, 20), 1)
  assert.equal(clampPage(2.7, 45, 20), 2)
  assert.equal(clampPage(Number.NaN, 45, 20), 1)
  assert.equal(clampPage(5, 0, 20), 1, 'فهرست خالی فقط یک صفحه دارد')
})

test('public list URLs honour limit and reset page on filter or size change', () => {
  // /news?page=2&limit=50 -> page 2 با اندازهٔ 50
  const state = readListUrlState('?page=2&limit=50', { defaultLimit: 20 })
  assert.equal(state.page, 2)
  assert.equal(state.limit, 50)
  assert.equal(state.offset, 50)

  // ورودی نامعتبر: اعشار/غیرعددی/منفی/limit خارج از فهرست -> پیش‌فرض سالم
  for (const query of ['?page=2.5', '?page=abc', '?page=-4', '?limit=7', '?limit=1000']) {
    const safe = readListUrlState(query, { defaultLimit: 20 })
    assert.equal(safe.page, 1, query)
    assert.equal(safe.offset, 0, query)
    assert.equal(safe.limit, 20, query)
  }

  // API عمومی سقف ۵۰ دارد: ۱۰۰ نباید از سایت پذیرفته شود، ولی در پنل مجاز است.
  assert.deepEqual(PUBLIC_PAGE_SIZES, [20, 50])
  // قرارداد مشترک همهٔ فهرست‌های عمومی: پیش‌فرض ۲۰ و عضو مجموعهٔ مجاز؛ SSR و
  // کلاینت هر دو همین را می‌خوانند، پس کلید کوئری‌شان نمی‌تواند فرق کند.
  assert.equal(PUBLIC_DEFAULT_PAGE_SIZE, 20)
  assert.ok(PUBLIC_PAGE_SIZES.includes(PUBLIC_DEFAULT_PAGE_SIZE))
  assert.equal(readListUrlState('', { defaultLimit: PUBLIC_DEFAULT_PAGE_SIZE, sizes: PUBLIC_PAGE_SIZES }).limit, 20)
  assert.equal(readListUrlState('?limit=50', { defaultLimit: 20, sizes: PUBLIC_PAGE_SIZES }).limit, 50)
  assert.equal(readListUrlState('?limit=100', { defaultLimit: 20, sizes: PUBLIC_PAGE_SIZES }).limit, 20)
  assert.equal(readListUrlState('?limit=100', { defaultLimit: 20 }).limit, 100)

  // تغییر فیلتر: دسته می‌ماند، page حذف، limit حفظ
  const filtered = resetListPaging('?page=3&limit=50', { defaultLimit: 20 })
  filtered.set('category', 'sverige')
  assert.equal(filtered.toString(), 'limit=50&category=sverige')

  // تغییر اندازهٔ صفحه: صفحهٔ ۱ و limit جدید
  const resized = writeListLimit('?page=3&category=sverige', 100, { defaultLimit: 20 })
  assert.equal(resized.get('limit'), '100')
  assert.equal(resized.get('category'), 'sverige')
  assert.equal(resized.has('page'), false, 'تغییر اندازهٔ صفحه به صفحهٔ ۱ برمی‌گردد')
  assert.equal(writeListLimit('?limit=100', 20, { defaultLimit: 20 }).toString(), '')
})
