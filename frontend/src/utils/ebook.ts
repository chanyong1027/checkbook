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

/** 목록 거르기. 전자책은 480 코드만이라 '종이책'에는 판별 못 한 979 전자책이 남을 수 있다 */
export type FormatFilter = 'all' | 'paper' | 'ebook'

export function matchesFormat(isbn13: string | null | undefined, filter: FormatFilter): boolean {
  if (filter === 'all') return true
  return isEbookCode(isbn13) === (filter === 'ebook')
}

export interface FormatView<T> {
  visible: T[]
  /** 거르기로 숨긴 수. '전체'면 0 */
  hidden: number
  /** 불러온 목록에 전자책이 하나라도 있는지(거르기를 보일지 정한다) */
  hasEbooks: boolean
}

/** 받은 순서는 바꾸지 않는다 */
export function formatView<T extends { isbn13: string | null }>(items: T[], filter: FormatFilter): FormatView<T> {
  const visible = items.filter(item => matchesFormat(item.isbn13, filter))
  return {
    visible,
    hidden: items.length - visible.length,
    hasEbooks: items.some(item => isEbookCode(item.isbn13)),
  }
}

/** 저장 키. 예전 '종이책만' 켜짐(PAPER_ONLY_LEGACY_KEY = '1')은 '종이책'으로 이어받는다 */
export const FORMAT_FILTER_KEY = 'checkbook_format_filter'
export const PAPER_ONLY_LEGACY_KEY = 'checkbook_paper_only'

export function parseFormatFilter(saved: string | null, legacyPaperOnly: string | null): FormatFilter {
  if (saved === 'paper') return 'paper'
  if (saved === 'all' || saved === 'ebook') return 'all' // 'ebook'은 저장하지 않지만 혹시 남았으면 전체로
  return legacyPaperOnly === '1' ? 'paper' : 'all'
}

/**
 * 다음 검색·다음 방문에 이어 갈 거르기. '종이책'만 이어 간다(도서관을 찾는 사람이 매번 고르지 않게).
 * '전자책'은 지금 검색에만 — 480 코드는 옛 전자책에만 있어, 이어 가면 요즘 책 검색이 빈 화면으로 시작해
 * 카카오를 3쪽까지 부른 뒤에야 멈춘다
 */
export function carriedFormatFilter(filter: FormatFilter): FormatFilter {
  return filter === 'paper' ? 'paper' : 'all'
}

/** 상세 화면의 칸 id(요약 카드의 href '#id'와 같다) */
export type DetailSectionId = 'library' | 'elibrary' | 'subscription' | 'buy' | 'stores'

// 전자책 코드로도 뜻이 있는 칸 — 제목으로 찾는 곳만. 허용 목록이라 나중에 칸을 더해도 전자책 화면엔 저절로 끼지 않는다
const EBOOK_SECTIONS: ReadonlySet<string> = new Set<DetailSectionId>(['elibrary', 'subscription'])

/**
 * 이 번호의 상세 화면에 그 칸을 보일지. 전자책 코드(480…)를 고른 사람에게는 전자책에 맞는 칸만 보인다 —
 * 종이책 칸(공공도서관·새 책·중고·매장)은 ISBN으로 찾아 이 코드로는 '확인할 수 없어요'만 떠 고장처럼 보였다.
 * 종이책·다른 비표준 코드는 모든 칸을 그대로 보인다(칸 안의 안내는 각 칸이 정한다)
 */
export function showsSection(isbn13: string | null | undefined, id: DetailSectionId | (string & {})): boolean {
  return !isEbookCode(isbn13) || EBOOK_SECTIONS.has(id)
}

/** 보이는 행 없이 받은 쪽이 이만큼 이어지면 자동으로 더 받지 않고 버튼을 보인다(걸러지는 책만 이어지는 검색어에서 50쪽까지 혼자 부르지 않게) */
export const HIDDEN_PAGE_STREAK_LIMIT = 3

/** 다음 쪽을 받은 뒤의 '보이는 행 없는 쪽' 연속 수. '전체'거나 한 행이라도 보이면 0으로 돌아간다 */
export function nextHiddenStreak(prev: number, pageItems: { isbn13: string | null }[], filter: FormatFilter): number {
  if (filter === 'all') return 0
  return pageItems.some(item => matchesFormat(item.isbn13, filter)) ? 0 : prev + 1
}
