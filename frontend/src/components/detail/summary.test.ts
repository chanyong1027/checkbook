import assert from 'node:assert/strict'
import test from 'node:test'

import type { ELibraryResult, ELibrarySearchResponse, LibraryState, PublicLibraryBatchItem } from '../../types'
import { CARD_DAILY_LIMIT, CARD_FAILED, allUnknownAdvice, elibNoAnswer, elibNotices, retryLabel, summarizeELibraries, summarizeLibraries } from './summary.ts'

function lib(state: LibraryState, reason: string | null = null): PublicLibraryBatchItem {
  return { libCode: String(Math.random()), name: '도서관', address: null, latitude: 0, longitude: 0, distanceKm: 1, homepage: null, state, reason }
}

const unknowns = (n: number) => Array.from({ length: n }, () => lib('UNKNOWN', 'UPSTREAM_ERROR'))

function site(status: ELibraryResult['status'], books: { available: boolean }[] = []): ELibraryResult {
  return {
    libraryId: Math.random(),
    libraryName: '전자도서관',
    vendorType: 'X',
    status,
    elapsedMs: 0,
    books: books.map(b => ({ title: '책', author: '', available: b.available })) as ELibraryResult['books'],
  }
}

function elib(results: ELibraryResult[], failures = 0): ELibrarySearchResponse {
  return {
    results,
    metadata: {
      totalElapsedMs: 0,
      searchedAt: '',
      failures: Array.from({ length: failures }, (_, i) => ({ libraryId: i, libraryName: null, reason: '로그인 필요 도서관' })),
    },
  }
}

test('공공도서관: 조회에 실패한 곳이 섞이면 없다고 단정하지 않는다', () => {
  assert.equal(summarizeLibraries([], unknowns(4), 5, '가까운 곳엔 없음').value, '아직 못 찾았어요')
  assert.equal(summarizeLibraries([], [], 5, '가까운 곳엔 없음').value, '가까운 곳엔 없음')
})

test('공공도서관: 대출 상태와 상관없이 소장한 곳 수를 말한다(대출 정보는 전날 기준이라 결론에 쓰지 않는다)', () => {
  const s = summarizeLibraries([lib('AVAILABLE'), lib('ON_LOAN'), lib('ON_LOAN')], [], 3, '-')
  assert.equal(s.value, '3곳 소장')
  assert.equal(s.tone, 'ok')
  assert.equal(summarizeLibraries([lib('ON_LOAN')], [], 1, '-').tone, 'ok')
})

test('공공도서관: 소장한 곳이 있고 실패한 곳이 섞이면 그렇게 말한다', () => {
  assert.equal(summarizeLibraries([lib('ON_LOAN'), lib('AVAILABLE')], unknowns(3), 5, '-').value, '2곳 소장 · 일부 조회 실패')
})

test('공공도서관: 물어본 곳이 모두 실패하면 없음이라 하지 않고 다시 시도를 안내한다', () => {
  assert.deepEqual(summarizeLibraries([], unknowns(5), 5, '가까운 곳엔 없음'), CARD_FAILED)
  assert.match(CARD_FAILED.note ?? '', /잠시 뒤/)
  // 아직 물어본 곳이 없으면 실패가 아니다
  assert.equal(allUnknownAdvice([], 0), null)
})

test('공공도서관: 모두 실패했고 하루 한도가 섞이면 내일로 안내한다', () => {
  const s = summarizeLibraries([], [...unknowns(4), lib('UNKNOWN', 'DAILY_LIMIT')], 5, '-')
  assert.deepEqual(s, CARD_DAILY_LIMIT)
  assert.match(CARD_DAILY_LIMIT.note ?? '', /내일/)
})

test('공공도서관: 다시 조회 버튼은 물을 곳 수를 말하고, 하루 한도가 섞이면 감춘다', () => {
  assert.equal(retryLabel([]), null)
  assert.equal(retryLabel(unknowns(2)), '2곳 다시 조회')
  assert.equal(retryLabel(unknowns(5)), '5곳 다시 조회')
  assert.equal(retryLabel(unknowns(7)), '가까운 5곳 다시 조회')
  assert.equal(retryLabel([...unknowns(2), lib('UNKNOWN', 'DAILY_LIMIT')]), null)
})

test('전자도서관: 한 곳 대출중, 한 곳 시간 초과면 모두 대출중이라 하지 않는다', () => {
  const s = summarizeELibraries(elib([site('SUCCESS', [{ available: false }]), site('TIMEOUT')]))
  assert.equal(s.value, '1곳 대출중 · 일부 조회 실패')
})

test('전자도서관: 성공한 곳이 빈 결과이고 실패가 섞이면 소장 없음으로 단정하지 않는다', () => {
  const s = summarizeELibraries(elib([site('SUCCESS'), site('FAILED')]))
  assert.equal(s.value, '아직 못 찾았어요')
})

test('전자도서관: 검색 전에 빠진 곳(로그인 필요 등)도 못 물어본 곳으로 센다', () => {
  const s = summarizeELibraries(elib([site('SUCCESS')], 1))
  assert.equal(s.value, '아직 못 찾았어요')
})

test('전자도서관: 한 곳만 대출중이고 나머지가 소장 없음이면 모두 대출중이라 하지 않는다', () => {
  const s = summarizeELibraries(elib([site('SUCCESS', [{ available: false }]), site('SUCCESS'), site('SUCCESS')]))
  assert.equal(s.value, '1곳 대출중')
})

test('전자도서관: 모두 답했으면 기존 결론을 그대로 쓴다', () => {
  assert.equal(summarizeELibraries(elib([site('SUCCESS', [{ available: false }])])).value, '1곳 대출중')
  assert.equal(summarizeELibraries(elib([site('SUCCESS')])).value, '소장 없음')
  assert.deepEqual(summarizeELibraries(elib([site('SUCCESS', [{ available: true }]), site('TIMEOUT')])), { value: '1곳 대출가능', tone: 'ok' })
  assert.deepEqual(summarizeELibraries(elib([site('TIMEOUT')])), CARD_FAILED)
})

test('전자도서관: 한 곳도 답하지 않았으면 이유에 맞게 안내한다', () => {
  const cases: Array<[string, ELibrarySearchResponse, string | null, string, RegExp[]]> = [
    ['일시적 실패', elib([site('FAILED'), site('TIMEOUT')]), 'RETRY', '조회 실패', [/잠시 뒤/]],
    ['모두 하루 한도', elib([site('DAILY_LIMIT')]), 'TOMORROW', '하루 한도 초과', [/한도를 다 썼어요.*내일/]],
    ['모두 빠진 곳', elib([], 2), 'EXCLUDED', '조회할 수 없는 곳', [/조회할 수 없는 곳/]],
    ['한도 + 일시적 실패', elib([site('DAILY_LIMIT'), site('TIMEOUT')]), 'RETRY', '조회 실패', [/잠시 뒤/, /내일/]],
    ['한도 + 빠진 곳', elib([site('DAILY_LIMIT')], 1), 'TOMORROW', '하루 한도 초과', [/인 곳은 내일/]],
  ]
  for (const [name, res, reason, value, notices] of cases) {
    assert.equal(elibNoAnswer(res), reason, name)
    assert.equal(summarizeELibraries(res).value, value, name)
    const lines = elibNotices(res)
    assert.equal(lines.length, notices.length, name)
    notices.forEach((pattern, i) => assert.match(lines[i], pattern, name))
  }
})

test('전자도서관: 답한 곳이 있으면 하루 한도인 곳만 덧붙여 알린다', () => {
  assert.equal(elibNoAnswer(elib([site('SUCCESS'), site('TIMEOUT')])), null)
  assert.deepEqual(elibNotices(elib([site('SUCCESS'), site('TIMEOUT')])), [])
  assert.equal(elibNotices(elib([site('SUCCESS'), site('DAILY_LIMIT')])).length, 1)
})
