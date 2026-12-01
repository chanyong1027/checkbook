/**
 * 책 검색 목록의 전자책 구분(12-01 커뮤니티 피드백 "전자책이 섞여 나온다").
 *
 * 카카오 책 검색 응답에는 전자책 표시가 없다. 예전 국내 전자책은 ISBN 대신 "480 + 종이책 ISBN-10" 꼴의 13자리 코드
 * (체험판은 글자가 섞인 480… 코드)를 써서, 앞자리 480이면 전자책이라고 확실히 말할 수 있다. 최근 전자책은
 * 진짜 ISBN(979…)을 받아 번호로는 종이책과 구분되지 않는다 — 추정(ISBN-10 없음·할인가 없음)은 종이책을
 * 잘못 표시할 수 있어 쓰지 않는다.
 */
// 13자리만 — 서버는 13자리가 없으면 ISBN-10을 그대로 넘기는데, 480으로 시작하는 일본 ISBN-10이 있다
const EBOOK_CODE = /^480[0-9A-Z]{10}$/

/** 서버는 카카오 ISBN이 비면 null을 준다 — 타입과 달리 null이 올 수 있어 받아 둔다 */
export function isEbookCode(isbn13: string | null | undefined): boolean {
  return typeof isbn13 === 'string' && EBOOK_CODE.test(isbn13.trim())
}

export interface PaperOnlyView<T> {
  visible: T[]
  /** 켰을 때 숨긴 전자책 수. 끄면 0 */
  hiddenEbooks: number
  /** 불러온 목록에 전자책이 하나라도 있는지(토글을 보일지 정한다) */
  hasEbooks: boolean
}

/** '종이책만 보기'. 받은 순서는 바꾸지 않는다 */
export function paperOnlyView<T extends { isbn13: string | null }>(items: T[], paperOnly: boolean): PaperOnlyView<T> {
  const paper = items.filter(item => !isEbookCode(item.isbn13))
  const ebooks = items.length - paper.length
  return {
    visible: paperOnly ? paper : items,
    hiddenEbooks: paperOnly ? ebooks : 0,
    hasEbooks: ebooks > 0,
  }
}

/** 보이는 행 없이 받은 쪽이 이만큼 이어지면 자동으로 더 받지 않고 버튼을 보인다(전자책만 이어지는 검색어에서 50쪽까지 혼자 부르지 않게) */
export const HIDDEN_PAGE_STREAK_LIMIT = 3

/** 다음 쪽을 받은 뒤의 '보이는 행 없는 쪽' 연속 수. 꺼져 있거나 한 행이라도 보이면 0으로 돌아간다 */
export function nextHiddenStreak(prev: number, pageItems: { isbn13: string | null }[], paperOnly: boolean): number {
  if (!paperOnly) return 0
  return pageItems.some(item => !isEbookCode(item.isbn13)) ? 0 : prev + 1
}
