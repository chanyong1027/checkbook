import assert from 'node:assert/strict'
import { test } from 'node:test'

import { isEbookCode, nextHiddenStreak, paperOnlyView } from './ebook.ts'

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
  const view = paperOnlyView([noIsbn, { isbn13: '4808957075425' }], true)
  assert.deepEqual(view.visible, [noIsbn])
  assert.equal(view.hiddenEbooks, 1)
})

test('보이는 행 없는 쪽만 연속으로 센다', () => {
  const ebookPage = [{ isbn13: '4800000000001' }, { isbn13: '480D120701080' }]
  const mixedPage = [{ isbn13: '4800000000001' }, { isbn13: '9788957075425' }]
  assert.equal(nextHiddenStreak(0, ebookPage, true), 1)
  assert.equal(nextHiddenStreak(2, ebookPage, true), 3)
  assert.equal(nextHiddenStreak(2, mixedPage, true), 0)
  assert.equal(nextHiddenStreak(2, ebookPage, false), 0) // 끄면 모두 보인다
  assert.equal(nextHiddenStreak(1, [], true), 2) // 빈 쪽도 보이는 행이 없다
})

const paper = { isbn13: '9788957075425' }
const ebook = { isbn13: '4808957075425' }
const trial = { isbn13: '480D120701080' }

test('끄면 그대로 보이고 숨긴 수는 0', () => {
  const view = paperOnlyView([paper, ebook, trial], false)
  assert.deepEqual(view.visible, [paper, ebook, trial])
  assert.equal(view.hiddenEbooks, 0)
  assert.equal(view.hasEbooks, true)
})

test('켜면 전자책만 빼고 순서는 그대로', () => {
  const other = { isbn13: '9791162203392' }
  const view = paperOnlyView([paper, ebook, other, trial], true)
  assert.deepEqual(view.visible, [paper, other])
  assert.equal(view.hiddenEbooks, 2)
})

test('전자책이 없으면 hasEbooks는 false', () => {
  assert.equal(paperOnlyView([paper], false).hasEbooks, false)
  assert.equal(paperOnlyView([], true).hasEbooks, false)
})

test('모두 전자책이면 켰을 때 보이는 것이 없다', () => {
  const view = paperOnlyView([ebook, trial], true)
  assert.deepEqual(view.visible, [])
  assert.equal(view.hiddenEbooks, 2)
})
