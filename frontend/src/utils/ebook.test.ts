import assert from 'node:assert/strict'
import { test } from 'node:test'

import { carriedFormatFilter, formatView, isEbookCode, nextHiddenStreak, parseFormatFilter, showsSection } from './ebook.ts'

// 번호는 카카오 '아가미' 검색 결과(12-01)의 꼴을 따른 것
test('480으로 시작하는 전자책 코드만 전자책으로 본다', () => {
  assert.equal(isEbookCode('4808957075425'), true) // 480 + 종이책 ISBN-10
  assert.equal(isEbookCode('480D120701080'), true) // 글자가 섞인 체험판 코드
  assert.equal(isEbookCode(' 4808957075425 '), true)
  assert.equal(isEbookCode('9788957075425'), false) // 같은 책의 종이책
  assert.equal(isEbookCode('9791169813280'), false) // 979 전자책일 수 있지만 번호로는 모른다
  assert.equal(isEbookCode('2008773000096'), false) // 서점 내부 코드
  assert.equal(isEbookCode('9784801234567'), false) // 가운데 480은 아니다
  assert.equal(isEbookCode(''), false)
  assert.equal(isEbookCode('4801234567'), false) // 480으로 시작하는 ISBN-10(서버가 13자리 없을 때 넘김)
  assert.equal(isEbookCode(null), false) // 서버는 카카오 ISBN이 비면 null을 준다
  assert.equal(isEbookCode(undefined), false)
})

test('ISBN이 null인 항목이 섞여도 깨지지 않고 종이책 쪽에 남는다', () => {
  const noIsbn = { isbn13: null }
  const items = [noIsbn, { isbn13: '4808957075425' }]
  assert.deepEqual(formatView(items, 'paper').visible, [noIsbn])
  assert.deepEqual(formatView(items, 'ebook').visible, [items[1]])
})

test('보이는 행 없는 쪽만 연속으로 센다', () => {
  const ebookPage = [{ isbn13: '4800000000001' }, { isbn13: '480D120701080' }]
  const paperPage = [{ isbn13: '9788957075425' }]
  const mixedPage = [{ isbn13: '4800000000001' }, { isbn13: '9788957075425' }]
  assert.equal(nextHiddenStreak(0, ebookPage, 'paper'), 1)
  assert.equal(nextHiddenStreak(2, ebookPage, 'paper'), 3)
  assert.equal(nextHiddenStreak(2, mixedPage, 'paper'), 0)
  assert.equal(nextHiddenStreak(2, paperPage, 'ebook'), 3) // 전자책만 볼 때는 종이책뿐인 쪽이 숨는다
  assert.equal(nextHiddenStreak(2, mixedPage, 'ebook'), 0)
  assert.equal(nextHiddenStreak(2, ebookPage, 'all'), 0) // 전체면 모두 보인다
  assert.equal(nextHiddenStreak(1, [], 'paper'), 2) // 빈 쪽도 보이는 행이 없다
})

const paper = { isbn13: '9788957075425' }
const ebook = { isbn13: '4808957075425' }
const trial = { isbn13: '480D120701080' }
const other = { isbn13: '9791162203392' }

test('전체면 그대로 보이고 숨긴 수는 0', () => {
  const view = formatView([paper, ebook, trial], 'all')
  assert.deepEqual(view.visible, [paper, ebook, trial])
  assert.equal(view.hidden, 0)
  assert.equal(view.hasEbooks, true)
})

test('종이책·전자책은 각각 그쪽만 남기고 순서는 그대로', () => {
  const items = [paper, ebook, other, trial]
  assert.deepEqual(formatView(items, 'paper').visible, [paper, other])
  assert.equal(formatView(items, 'paper').hidden, 2)
  assert.deepEqual(formatView(items, 'ebook').visible, [ebook, trial])
  assert.equal(formatView(items, 'ebook').hidden, 2)
})

test('전자책이 없으면 hasEbooks는 false — 거르기에 상관없이 불러온 목록 기준', () => {
  assert.equal(formatView([paper], 'all').hasEbooks, false)
  assert.equal(formatView([paper], 'ebook').hasEbooks, false)
  assert.equal(formatView([], 'paper').hasEbooks, false)
  assert.equal(formatView([paper, ebook], 'paper').hasEbooks, true) // 숨겨도 있으면 거르기를 남긴다
})

test('한쪽만 있는데 반대쪽을 고르면 보이는 것이 없다', () => {
  assert.deepEqual(formatView([ebook, trial], 'paper').visible, [])
  assert.deepEqual(formatView([paper, other], 'ebook').visible, [])
})

test('다음 검색·방문에는 종이책만 이어 가고 전자책은 전체로', () => {
  assert.equal(carriedFormatFilter('paper'), 'paper')
  assert.equal(carriedFormatFilter('ebook'), 'all')
  assert.equal(carriedFormatFilter('all'), 'all')
})

test('저장값: 새 값이 있으면 그대로, 없으면 예전 종이책만 켜짐을 종이책으로', () => {
  assert.equal(parseFormatFilter('paper', null), 'paper')
  assert.equal(parseFormatFilter('ebook', '1'), 'all') // 전자책은 이어 가지 않는다
  assert.equal(parseFormatFilter('all', '1'), 'all')
  assert.equal(parseFormatFilter(null, '1'), 'paper')
  assert.equal(parseFormatFilter(null, null), 'all')
  assert.equal(parseFormatFilter('weird', null), 'all') // 손상된 값은 전체
})

const ALL_SECTIONS = ['library', 'elibrary', 'subscription', 'buy', 'stores'] as const
const shown = (isbn13: string) => ALL_SECTIONS.filter(id => showsSection(isbn13, id))

test('전자책 코드 상세는 전자도서관·구독 칸만 보인다', () => {
  assert.deepEqual(shown('4808957075425'), ['elibrary', 'subscription'])
  assert.deepEqual(shown('480D120701080'), ['elibrary', 'subscription'])
  assert.equal(showsSection('4808957075425', 'newSection'), false) // 허용 목록 밖의 새 칸도 숨긴다
})

test('종이책과 480이 아닌 비표준 코드는 모든 칸을 그대로 보인다', () => {
  assert.deepEqual(shown('9788957075425'), [...ALL_SECTIONS])
  assert.deepEqual(shown('9791169813280'), [...ALL_SECTIONS])
  assert.deepEqual(shown('2008773000096'), [...ALL_SECTIONS]) // 서점 내부 코드 — 칸 안의 안내는 지금처럼
})
