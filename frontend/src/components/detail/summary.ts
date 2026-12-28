// 한눈 요약의 결론 계산(도서관·전자도서관). 화면과 떼어 두어 테스트로 묶는다.
// 응답하지 않은 곳이 섞이면 '모두 대출중'·'없음' 같은 부정적인 결론을 단정하지 않는다
import type { ELibraryResult, ELibrarySearchResponse, PublicLibraryBatchItem } from '../../types'
import type { SummaryTone } from './BookPanel'
import type { Tone } from './parts'

export interface SummaryValue {
  value: string
  tone: SummaryTone
  /** 칸 아래 작은 글씨를 바꿀 때만 준다 */
  note?: string
  /** 주변을 찾을 기준(위치·기준 도서관)이 아직 없다 — 카드 버튼이 목록 대신 위치를 묻는다 */
  needsOrigin?: boolean
}

const PARTIAL = '일부 조회 실패'

/** 못 가져왔다: 이유가 무엇이든 할 일은 '잠시 뒤 다시'라 한 가지 말로 보인다 */
export const CARD_FAILED: SummaryValue = { value: '조회 실패', tone: 'warn', note: '잠시 뒤 다시 시도해 주세요' }
/** 하루 한도: 잠시 뒤에 다시 해도 안 되므로 따로 말한다 */
export const CARD_DAILY_LIMIT: SummaryValue = { value: '하루 한도 초과', tone: 'neutral', note: '오늘 이용이 많았어요. 내일 다시 시도해 주세요' }
// 못 물어본 곳이 있으면 '없음'으로 단정하지 않는다
const CARD_NOT_FOUND_YET: SummaryValue = { value: '아직 못 찾았어요', tone: 'off', note: '일부 도서관은 조회하지 못했어요' }

// 전자도서관 사이트 하나의 결과를 상태 칩으로. 사이트가 실패하면 '없음'과 구분해 보인다
export function elibSiteStatus(result: ELibraryResult): { tone: Tone; label: string } {
  switch (result.status) {
    case 'FAILED':
    case 'TIMEOUT': return { tone: 'unknown', label: '조회 실패' }
    // 이 도서관 사이트의 하루 조회 상한(작은 사이트 보호) — 자정에 풀린다
    case 'DAILY_LIMIT': return { tone: 'unknown', label: '하루 한도 초과' }
  }
  if (result.books.some(b => b.available)) return { tone: 'ok', label: '대출가능' }
  if (result.books.length > 0) return { tone: 'off', label: '대출중' }
  return { tone: 'off', label: '소장 없음' }
}

/**
 * 물어본 도서관이 모두 확인 못 함이면 무엇을 안내할지. 한 곳이라도 답했으면 null.
 * 하루 한도는 잠시 뒤에 다시 해도 안 되므로 내일로 안내한다
 */
export function allUnknownAdvice(unknown: PublicLibraryBatchItem[], checkedCount: number): 'RETRY' | 'TOMORROW' | null {
  if (checkedCount === 0 || unknown.length < checkedCount) return null
  return hasDailyLimit(unknown) ? 'TOMORROW' : 'RETRY'
}

/** 정보나루 하루 한도는 도서관 전체에 걸린다 — 한 곳이라도 한도면 나머지도 오늘은 다시 물을 수 없다 */
export function hasDailyLimit(unknown: PublicLibraryBatchItem[]): boolean {
  return unknown.some(item => item.reason === 'DAILY_LIMIT')
}

/** 한 번에 다시 묻는 곳 수(서버 배치 상한) */
export const RETRY_BATCH = 5

/** 다시 묻는 버튼 문구. 다시 물어도 소용없거나 물을 곳이 없으면 null(버튼을 감춘다) */
export function retryLabel(unknown: PublicLibraryBatchItem[]): string | null {
  if (unknown.length === 0 || hasDailyLimit(unknown)) return null
  return unknown.length > RETRY_BATCH ? `가까운 ${RETRY_BATCH}곳 다시 조회` : `${unknown.length}곳 다시 조회`
}

/** 도서관 칸 안에 보이는 안내 */
export const ALL_UNKNOWN_MESSAGE = {
  RETRY: '도서관 정보를 불러오지 못했어요. 잠시 뒤 다시 시도해 주세요',
  TOMORROW: '오늘은 도서관 조회가 많아 확인할 수 없어요. 내일 다시 시도해 주세요',
} as const

// 공공도서관 칸의 결론. found = 소장(대출가능·대출중) 기관, unknown = 확인 못 한 기관, checkedCount = 물어본 기관 수.
// 결론은 소장 수로만 낸다 — 정보나루 소장은 홈페이지와 99% 맞지만 '대출가능'은 24%만 맞았다(11-03 실측, 117곳).
// 확인 못 한 곳이 섞이면 '없음'을 단정하지 않는다
export function summarizeLibraries(
  found: PublicLibraryBatchItem[],
  unknown: PublicLibraryBatchItem[],
  checkedCount: number,
  emptyLabel: string,
): SummaryValue {
  const advice = allUnknownAdvice(unknown, checkedCount)
  if (advice === 'TOMORROW') return CARD_DAILY_LIMIT
  if (advice === 'RETRY') return CARD_FAILED
  if (found.length > 0) {
    return { value: unknown.length > 0 ? `${found.length}곳 소장 · ${PARTIAL}` : `${found.length}곳 소장`, tone: 'ok' }
  }
  return unknown.length > 0 ? CARD_NOT_FOUND_YET : { value: emptyLabel, tone: 'off' }
}

/**
 * 고른 전자도서관이 한 곳도 답하지 않았을 때의 이유. 한 곳이라도 답했으면 null.
 * 다시 해서 될 수 있는 실패가 하나라도 있으면 다시 시도를 먼저 권한다.
 */
export function elibNoAnswer(res: ELibrarySearchResponse): 'RETRY' | 'TOMORROW' | 'EXCLUDED' | null {
  if (res.results.some(r => ['ok', 'off'].includes(elibSiteStatus(r).tone))) return null
  if (res.results.some(r => r.status === 'FAILED' || r.status === 'TIMEOUT')) return 'RETRY'
  return res.results.some(r => r.status === 'DAILY_LIMIT') ? 'TOMORROW' : 'EXCLUDED'
}

const ELIB_LIMIT_LINE = '‘하루 한도 초과’인 곳은 내일 다시 시도해 주세요'

/** 전자도서관 칸의 안내 줄들. 실패 이유가 섞이면 함께 보인다(빠진 곳의 이유는 아래 목록에 따로 나온다) */
export function elibNotices(res: ELibrarySearchResponse): string[] {
  const reason = elibNoAnswer(res)
  const limited = res.results.some(r => r.status === 'DAILY_LIMIT')
  if (reason === 'EXCLUDED') return ['고른 전자도서관은 여기서 조회할 수 없는 곳이에요']
  if (reason === 'TOMORROW' && res.metadata.failures.length === 0) {
    return ['고른 전자도서관은 오늘 조회 한도를 다 썼어요. 내일 다시 시도해 주세요']
  }
  return [
    ...(reason === 'RETRY' ? ['전자도서관 정보를 불러오지 못했어요. 잠시 뒤 다시 시도해 주세요'] : []),
    ...(limited ? [ELIB_LIMIT_LINE] : []),
  ]
}

// 확인 못 한 곳 = 답이 없던 사이트 + 검색 전에 빠진 곳(로그인 필요·비활성 등, metadata.failures — results와 겹치지 않음)
export function summarizeELibraries(res: ELibrarySearchResponse): SummaryValue {
  const checked = res.results.filter(r => ['ok', 'off'].includes(elibSiteStatus(r).tone))
  switch (elibNoAnswer(res)) {
    case 'RETRY': return CARD_FAILED
    case 'TOMORROW': return CARD_DAILY_LIMIT
    case 'EXCLUDED': return { value: '조회할 수 없는 곳', tone: 'neutral', note: '여기서 조회할 수 없는 전자도서관이에요' }
  }
  const unanswered = res.results.length - checked.length + res.metadata.failures.length
  const available = checked.filter(r => elibSiteStatus(r).tone === 'ok').length
  if (available > 0) return { value: `${available}곳 대출가능`, tone: 'ok' }
  const held = checked.filter(r => r.books.length > 0).length
  // '모두 대출중'이라 하면 소장 없는 곳까지 책이 있는 것처럼 읽힌다 — 대출중인 곳 수만 말한다
  if (held > 0) return { value: unanswered > 0 ? `${held}곳 대출중 · ${PARTIAL}` : `${held}곳 대출중`, tone: 'off' }
  return unanswered > 0 ? CARD_NOT_FOUND_YET : { value: '소장 없음', tone: 'off' }
}
