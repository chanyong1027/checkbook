import { useState, useEffect, useMemo, useRef } from 'react'
import { searchBooks, searchMain, searchELibraries } from '../api'
import { toUserMessage } from '../api/errors.ts'
import type {
  BookCandidate,
  MillieAvailability,
  SearchResponse,
  SearchSectionStatus,
  ELibraryResult,
  ELibrarySearchResponse,
} from '../types'
import { OffStoreList } from './OffStoreList'
import { LibrarySection, type LibrarySummary } from './library/LibrarySection'
import { usePreferences } from '../preferences/PreferencesContext'
import {
  BookIcon,
  ClockIcon,
  ExternalIcon,
  HeadphonesIcon,
  LibraryIcon,
  RefreshIcon,
  SettingsIcon,
  StoreIcon,
  TabletIcon,
} from './shared/icons'
import { BookPanel, type SummaryItem } from './detail/BookPanel'
import { DetailSection, ExternalButton, GroupHeading, SectionNotice, SectionSkeleton, StatusChip } from './detail/parts'
import { CARD_DAILY_LIMIT, CARD_FAILED, elibNoAnswer, elibNotices, elibSiteStatus, summarizeELibraries, type SummaryValue } from './detail/summary'
import { isSafeUrl } from '../utils/url'
import { isValidIsbn13 } from '../utils/isbn'
import { sendActivity } from '../utils/beacon.ts'
import { isEbookCode, showsSection, type DetailSectionId } from '../utils/ebook.ts'
import { FeedbackButton } from './feedback/FeedbackButton'

interface Props {
  isbn13: string
  initialBook?: BookCandidate | null
  onReset: () => void
}

// --- Status helpers ---

// 대출가능 → 대출중·소장 없음 → 조회 실패 순
function elibRank(result: ELibraryResult): number {
  const tone = elibSiteStatus(result).tone
  return tone === 'ok' ? 0 : tone === 'off' ? 1 : 2
}

/** 공유 링크 첫 진입 때 카카오 후보 조회를 기다리는 최대 시간. 넘기면 힌트 없이 통합 검색을 시작한다 */
const COLD_FETCH_TIMEOUT_MS = 3000

/**
 * 새책 칸 안내 문구. 가격을 보여 줄 수 없는 경우만 문구를 돌려준다(null이면 가격 행 또는 숨김).
 * 모르는 사유는 status로 처리한다.
 */
function newBookNoticeText(status: SearchSectionStatus, reason?: string | null): string | null {
  switch (reason) {
    case 'NON_STANDARD_ISBN': return '정식 ISBN이 없는 책이라 가격을 찾을 수 없어요'
    case 'NOT_FOUND': return 'YES24에 판매 정보가 없어요'
    case 'PRICE_UNAVAILABLE': return 'YES24에 가격 정보가 없어요'
    case 'RATE_LIMITED': return '지금 이용이 많아 가격을 불러오지 못했어요. 잠시 뒤 다시 시도해 주세요'
    case 'DAILY_LIMIT': return '오늘 이용이 많아 가격을 불러올 수 없어요. 내일 다시 시도해 주세요'
  }
  return status === 'FAILED' ? '가격을 불러오지 못했어요. 잠시 뒤 다시 시도해 주세요' : null
}

function formatLabel(format: MillieAvailability['format']): string {
  switch (format) {
    case 'EBOOK': return '전자책'
    case 'AUDIOBOOK': return '오디오북'
    case 'EBOOK_AND_AUDIOBOOK': return '전자책·오디오북'
    default: return '구독 가능'
  }
}

// --- E-library selector bottom sheet content ---

/**
 * 책 정보를 못 받았을 때 책 카드 문구. 서버의 YES24 조회 결과(identification.yes24)로 고른다.
 * 검색 요청 자체가 실패했거나 모르는 값이면 일반 문구.
 */
function bookInfoNoticeText(yes24?: string): string {
  switch (yes24) {
    case 'NOT_FOUND': return 'YES24에 등록되지 않은 책이에요'
    case 'SKIPPED': return '정식 ISBN이 없는 책이라 책 정보를 불러올 수 없어요'
    case 'RATE_LIMITED': return '지금 이용이 많아 책 정보를 불러오지 못했어요. 잠시 뒤 다시 시도해 주세요'
    case 'DAILY_LIMIT': return '오늘 이용이 많아 책 정보를 불러올 수 없어요. 내일 다시 시도해 주세요'
    default: return '책 정보를 불러오지 못했어요. 잠시 뒤 다시 시도해 주세요'
  }
}

// --- Main component ---

export function BookDetailPage({ isbn13, initialBook, onReset }: Props) {
  // Search API state
  const [searchResult, setSearchResult] = useState<SearchResponse | null>(null)
  const [searchLoading, setSearchLoading] = useState(true)
  const [searchError, setSearchError] = useState<string | null>(null)
  // 새 검색 결과마다 증가 — 공공도서관 목록의 누적 페이징 상태를 key 리마운트로 리셋
  const [libraryCardSummary, setLibraryCardSummary] = useState<LibrarySummary>({ value: '확인 중', tone: 'loading' })

  // E-library state
  const [elibResult, setElibResult] = useState<ELibrarySearchResponse | null>(null)
  const [elibLoading, setElibLoading] = useState(false)
  const [elibError, setElibError] = useState<string | null>(null)
  const { preferences, pendingELibraryIds, openSettings } = usePreferences()
  const savedElibIds = preferences.eLibraryIds
  // 저장 값이 바뀔 때만 검색을 다시 부르려고 비교용 문자열로 둔다(배열은 저장할 때마다 새 객체)
  const savedElibKey = savedElibIds.join(',')

  // Location state
  const [useLocation, setUseLocation] = useState(false)
  const [locLoading, setLocLoading] = useState(false)
  const [locError, setLocError] = useState<string | null>(null)
  const userLatRef = useRef<number | null>(null)
  const userLonRef = useRef<number | null>(null)

  // Bottom sheet

  // Cold-entry book metadata (Kakao) — initialBook이 없을 때 채워짐
  const [coldBook, setColdBook] = useState<BookCandidate | null>(null)
  // Cold-fetch 완료 플래그 — warm 진입은 처음부터 true, cold 진입은 fetch 종료(성공/실패) 후 true
  // e-lib 검색이 서버 응답 메타로 락되는 race condition 방지 + cold 진입 시 통합 검색 시작 시점(힌트 확보 후 1회)
  const [coldFetchDone, setColdFetchDone] = useState<boolean>(Boolean(initialBook))

  // AbortControllers
  const searchAbort = useRef<AbortController | null>(null)
  const elibAbort = useRef<AbortController | null>(null)
  const coldBookAbort = useRef<AbortController | null>(null)

  // 설정에서 전자도서관을 바꿔 저장하면 칸이 다시 검색하며 시트를 연 버튼이 사라진다(스켈레톤으로 바뀜).
  // 포커스가 body로 떨어지지 않게, 검색이 끝나 칸이 다시 그려진 뒤 칸 제목으로 옮긴다
  const prevElibKey = useRef(savedElibKey)
  // 'waiting': 저장으로 목록이 바뀜 → 'loading': 다시 검색 시작을 봄 → 끝나면 포커스. 바뀐 그 렌더에서는 아직
  // 로딩 전이라 바로 옮기면 곧 스켈레톤으로 바뀌며 다시 잃는다
  const elibFocusStage = useRef<'idle' | 'waiting' | 'loading'>('idle')
  useEffect(() => {
    if (prevElibKey.current !== savedElibKey) {
      prevElibKey.current = savedElibKey
      elibFocusStage.current = 'waiting'
    }
    if (elibFocusStage.current === 'idle') return
    // 책 정보가 없으면 검색이 돌지 않는다 — 기다리지 않는다(나중에 엉뚱한 때 포커스를 옮기지 않게)
    if (!displayBook) {
      elibFocusStage.current = 'idle'
      return
    }
    if (elibLoading) {
      elibFocusStage.current = 'loading'
      return
    }
    // 빈 목록(검색 없음)이면 기다릴 로딩이 없다 — 바로 옮긴다
    if (elibFocusStage.current === 'waiting' && savedElibIds.length > 0) return
    elibFocusStage.current = 'idle'
    // 포커스를 잃었을 때만 되살린다 — 사용자가 이미 다른 곳으로 옮겼으면 그대로 둔다
    const active = document.activeElement
    if (active && active !== document.body) return
    document.getElementById('elibrary-title')?.focus({ preventScroll: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [elibLoading, savedElibKey])

  // 활성 신호: 상세를 열 때마다 한 번(공유 링크로 바로 온 경우 포함). ISBN은 싣지 않는다
  useEffect(() => {
    sendActivity('detail')
  }, [isbn13])

  // --- API calls with race guard ---

  function runSearch() {
    searchAbort.current?.abort()
    const controller = new AbortController()
    searchAbort.current = controller
    setSearchLoading(true)
    setSearchError(null)
    // 이미 가진 후보 정보를 힌트로 보낸다 — YES24가 실패하거나 못 찾아도 서버가 책 정보·밀리 조회를 유지한다
    const hintBook = initialBook ?? coldBook
    const hint = hintBook
      ? { title: hintBook.title, author: hintBook.author, publisher: hintBook.publisher, cover: hintBook.coverUrl }
      : null
    // 도서관은 도서관 칸이 배치로 따로 찾는다(D7-1 T1) — 통합 검색엔 좌표를 보내지 않아 도서관 조회가 빠진다
    searchMain(isbn13, controller.signal, hint)
      .then(res => {
        if (searchAbort.current === controller) {
          setSearchResult(res)
        }
      })
      .catch(err => {
        if (err.name !== 'AbortError' && searchAbort.current === controller) {
          setSearchError(toUserMessage(err, '책 정보를 불러오지 못했어요. 다시 시도해 주세요'))
        }
      })
      .finally(() => {
        if (searchAbort.current === controller) setSearchLoading(false)
      })
  }

  function runElibSearch(ids: number[], title: string, author: string) {
    elibAbort.current?.abort()
    if (ids.length === 0) {
      setElibResult(null)
      setElibError(null)
      setElibLoading(false)
      return
    }
    const controller = new AbortController()
    elibAbort.current = controller
    setElibLoading(true)
    setElibError(null)
    searchELibraries(title, author, ids.join(','), controller.signal)
      .then(res => {
        if (elibAbort.current === controller) setElibResult(res)
      })
      .catch(err => {
        if (err.name !== 'AbortError' && elibAbort.current === controller) {
          setElibError(toUserMessage(err, '전자도서관을 조회하지 못했어요. 다시 시도해 주세요'))
        }
      })
      .finally(() => {
        if (elibAbort.current === controller) setElibLoading(false)
      })
  }

  // --- Display book: initialBook 우선, 콜드 진입 시 Kakao(coldBook), 그래도 없으면 searchResult.book(YES24·힌트) ---
  // Kakao 우선 이유: 검색 리스트(warm)와 동일한 소스로 통일해 카드 표기 불일치 방지

  const displayBook: BookCandidate | null = useMemo(() => {
    if (initialBook) return initialBook
    if (coldBook) return coldBook
    const fetched = searchResult?.book
    if (fetched && fetched.title) {
      return {
        title: fetched.title,
        author: fetched.author ?? '',
        isbn13: fetched.isbn13 ?? isbn13,
        publisher: fetched.publisher ?? '',
        coverUrl: fetched.coverUrl ?? '',
        publishedAt: '',
      }
    }
    return null
  }, [initialBook, coldBook, searchResult, isbn13])

  // --- Cold entry: initialBook이 없으면 Kakao에서 책 메타데이터 fetch ---

  useEffect(() => {
    if (initialBook) return
    coldBookAbort.current?.abort()
    const controller = new AbortController()
    coldBookAbort.current = controller
    // 통합 검색이 이 조회의 완료를 기다리므로 제한 시간을 둔다. 넘기면 힌트 없이 검색을 시작한다
    // (서버의 카카오 호출은 연결·읽기 각 1초 — 정상이면 이 안에 끝난다)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, COLD_FETCH_TIMEOUT_MS)
    searchBooks(isbn13, 1, 1, controller.signal)
      .then(res => {
        if (controller.signal.aborted) return
        // exact ISBN match만 채택 — Kakao 가 다른 판본을 첫 결과로 줄 수 있음
        const found = res.items.find(b => b.isbn13 === isbn13)
        if (found) setColdBook(found)
      })
      .catch(() => {
        // Kakao 실패 → 힌트 없이 검색, searchResult.book(YES24) 폴백
      })
      .finally(() => {
        clearTimeout(timer)
        // 화면 이탈로 취소된 경우만 완료로 치지 않는다. 제한 시간 초과는 '실패로 완료'
        if (!controller.signal.aborted || timedOut) setColdFetchDone(true)
      })
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [initialBook, isbn13])

  // --- 통합 검색: warm은 즉시, cold는 Kakao 조회 '완료' 뒤 1회 ---
  // coldBook != null 이 아니라 완료(성공·오류·빈 결과·ISBN 불일치 모두)를 기다린다. 그래야 실패해도 검색이 시작되고,
  // 힌트 없는 요청과 힌트 있는 요청이 두 번 나가지 않는다. 대기 중 허용된 위치는 ref로 이 요청에 실린다

  useEffect(() => {
    if (!coldFetchDone) return
    runSearch()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coldFetchDone])

  useEffect(() => {
    return () => {
      searchAbort.current?.abort()
      elibAbort.current?.abort()
    }
  }, [])

  // --- Initial e-lib trigger: displayBook 가 처음 준비된 시점에 1회만 실행 ---

  useEffect(() => {
    if (!displayBook) return
    // cold 진입 시 Kakao(coldBook) 가 settle 될 때까지 대기
    // — 서버 응답이 먼저 와서 displayBook 이 서버 값으로 채워지는 race condition 방지
    if (!coldFetchDone) return
    // 처음 준비됐을 때 + 내 도서관 설정에서 전자도서관을 바꿔 저장했을 때 다시 부른다(빈 목록이면 결과를 비운다).
    // 가드는 일부러 두지 않음: Strict Mode 더블마운트의 2회 실행은 runElibSearch 내부 abort+재요청으로 안전
    runElibSearch(savedElibIds, displayBook.title, displayBook.author)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [displayBook, coldFetchDone, savedElibKey])

  // --- Helpers ---

  /** silent: 권한이 이미 있어 화면이 스스로 부른 요청 — 실패해도 누르지 않은 오류를 띄우지 않고 버튼만 남긴다 */
  function handleGetLocation(options?: { silent?: boolean }) {
    const silent = options?.silent === true
    if (!navigator.geolocation) {
      if (!silent) setLocError('이 브라우저에서는 위치를 쓸 수 없어요')
      return
    }
    setLocLoading(true)
    setLocError(null)
    navigator.geolocation.getCurrentPosition(
      pos => {
        const { latitude, longitude } = pos.coords
        userLatRef.current = latitude
        userLonRef.current = longitude
        setUseLocation(true)
        setLocLoading(false)
        // 도서관은 통합 검색이 아니라 도서관 칸이 따로 찾는다(D7-1) — 통합 검색을 다시 부르지 않는다
      },
      (err) => {
        setLocLoading(false)
        if (silent) return
        const msg =
          err.code === 1 ? '위치 권한이 꺼져 있어요. 브라우저 설정에서 켜 주세요' :
          err.code === 2 ? '위치를 찾지 못했어요. 기기의 위치 서비스가 켜져 있는지 확인해 주세요' :
          err.code === 3 ? '위치를 찾는 데 너무 오래 걸려요. 다시 시도해 주세요' :
          '위치를 찾지 못했어요. 다시 시도해 주세요'
        setLocError(msg)
      },
    )
  }

  // --- 칸 상태(메타데이터) ---
  const usedBookProductUrl = searchResult?.usedBook?.productUrl
  const usedSection = searchResult?.metadata.sectionStatuses.find(s => s.section === 'USED_BOOK')
  const libSection = searchResult?.metadata.sectionStatuses.find(s => s.section === 'PUBLIC_LIBRARY')
  const newBookSection = searchResult?.metadata.sectionStatuses.find(s => s.section === 'NEW_BOOK')
  const newBookNotice = newBookSection ? newBookNoticeText(newBookSection.status, newBookSection.reason) : null
  const subSection = searchResult?.metadata.sectionStatuses.find(s => s.section === 'SUBSCRIPTION')
  // 다시 검색이 실패하면 옛 결과를 쓰지 않는다(runSearch는 searchResult를 지우지 않는다) — 본문은 이 값만 본다
  const result = searchError ? null : searchResult

  const hasSavedElibs = savedElibIds.length > 0
  // 전자책 코드(480…)를 고른 사람에게는 전자책에 맞는 칸(전자도서관·구독)만 보인다(utils/ebook.ts showsSection).
  // 통합 검색을 기다리지 않고 번호로 정해 종이책 칸이 잠깐 비치지도 않게
  const ebookOnly = isEbookCode(isbn13)
  // 칸 이름은 좁은 타입으로 받아 오타를 tsc가 잡게 한다(요약 카드의 href만 문자열로 넘긴다)
  const shows = (id: DetailSectionId) => showsSection(isbn13, id)

  // 통합 검색·카카오 조회가 모두 끝났는데도 책 제목이 없을 때. '없는 책'으로 단정하지 않는다 —
  // 호출 제한·장애·YES24 미등록을 구분해 책 패널에 이유를 보이고, 나머지 칸(도서관·중고 등)은 그대로 보여 준다
  const bookInfoNotice = !searchLoading && coldFetchDone && !displayBook
    ? bookInfoNoticeText(searchError ? undefined : searchResult?.metadata.identification?.yes24)
    : null

  // 표준 ISBN이 아니면 도서관·매장 모두 위치로 풀 수 없다 — 그때만 위치를 묻지 않는다
  const locationNeeded = (shows('library') || shows('stores')) && libSection?.reason !== 'NON_STANDARD_ISBN'

  // --- 한눈 요약(각 칸의 결과로 화면에서 계산) ---
  const loadingItem = { value: '확인 중', tone: 'loading' as const }
  const noBookInfoItem: SummaryValue = { ...CARD_FAILED, note: '책 정보를 불러오지 못했어요' }
  // 요청 자체가 실패했으면 그 오류 문구를 이유로 보인다(하루 한도면 '내일'이라고 말한다)
  const requestFailed = (reason: string | null): SummaryValue => (reason ? { ...CARD_FAILED, note: reason } : CARD_FAILED)

  function librarySummary(): LibrarySummary {
    if (libSection?.reason === 'NON_STANDARD_ISBN' || !isValidIsbn13(isbn13)) {
      return { value: '정식 ISBN 없음', tone: 'neutral', note: 'ISBN으로 찾는 곳이라 조회할 수 없어요' }
    }
    return libraryCardSummary
  }

  function elibSummary(): SummaryValue {
    if (!displayBook) return bookInfoNotice ? noBookInfoItem : loadingItem
    if (pendingELibraryIds) return { value: '다시 고르기', tone: 'neutral' }
    if (!hasSavedElibs) return { value: '도서관을 골라 주세요', tone: 'neutral' }
    if (elibError) return requestFailed(elibError)
    if (elibLoading || !elibResult) return loadingItem
    return summarizeELibraries(elibResult)
  }

  function subscriptionSummary(): SummaryValue {
    if (searchLoading) return loadingItem
    if (searchError || !searchResult) return requestFailed(searchError)
    if (subSection?.status !== 'SUCCESS') {
      return subSection?.reason === 'DAILY_LIMIT' ? CARD_DAILY_LIMIT
        : subSection?.reason === 'NO_METADATA' ? noBookInfoItem
        : CARD_FAILED
    }
    const millie = searchResult.subscription.millie
    return millie.available ? { value: formatLabel(millie.format), tone: 'ok' } : { value: '없음', tone: 'off' }
  }

  function newBookSummary(): SummaryValue {
    if (searchLoading) return loadingItem
    if (searchError || !searchResult) return requestFailed(searchError)
    if (!newBookNotice && searchResult.newBook) {
      return { value: `${searchResult.newBook.price.toLocaleString()}원`, tone: 'neutral' }
    }
    if (newBookSection?.reason === 'DAILY_LIMIT') return CARD_DAILY_LIMIT
    if (newBookSection?.reason === 'RATE_LIMITED' || newBookSection?.status === 'FAILED') return CARD_FAILED
    return { value: '가격 정보 없음', tone: 'neutral' }
  }

  // 카드 버튼 문구와 바깥 링크가 같은 조건을 보게 한 곳에서 정한다(링크가 없는데 '밀리에서 읽기'로 보이지 않게)
  const resultReady = !searchLoading && !searchError
  const millieUrl = resultReady && subSection?.status === 'SUCCESS' && searchResult?.subscription.millie.available
    && isSafeUrl(searchResult.subscription.millie.detailUrl) ? searchResult.subscription.millie.detailUrl! : undefined
  const yes24Url = resultReady && !newBookNotice && searchResult?.newBook && isSafeUrl(searchResult.newBook.productUrl)
    ? searchResult.newBook.productUrl : undefined

  const allSummary: SummaryItem[] = [
    { href: '#library', label: '공공도서관',
      action: '도서관 목록 보기',
      note: '대출 정보는 어제 기준이라 다를 수 있어요',
      ...librarySummary() }, // 결과에 따라 note도 바뀐다
    { href: '#elibrary', label: '전자도서관',
      // 책 정보가 없으면 전자도서관을 검색할 수 없다 — 고르기 대신 그 이유가 있는 칸으로 안내
      action: bookInfoNotice ? '전자도서관 안내 보기' : pendingELibraryIds ? '남길 곳 고르기' : hasSavedElibs ? '대출 목록 보기' : '전자도서관 고르기',
      note: pendingELibraryIds ? '5곳까지만 고를 수 있어요. 남길 곳을 골라 주세요'
        : hasSavedElibs ? `내가 고른 ${savedElibIds.length}곳에서 확인` : '5곳까지 고를 수 있어요',
      ...elibSummary() },
    { href: '#subscription', label: '밀리의서재',
      action: millieUrl ? '밀리에서 읽기' : '구독 정보 보기',
      note: '밀리의서재 구독 회원 이용',
      ...subscriptionSummary(),
      externalUrl: millieUrl, out: 'millie' },
    { href: '#buy', label: '새 책 · 중고',
      action: yes24Url ? 'YES24에서 보기' : '구매 정보 보기',
      note: '새 책 가격이에요. 중고는 알라딘에서 볼 수 있어요',
      ...newBookSummary(),
      externalUrl: yes24Url, out: 'yes24' },
  ]
  const summary = allSummary.filter(item => showsSection(isbn13, item.href.slice(1)))

  function handleSummaryNavigate(href: string) {
    if (href === '#elibrary' && displayBook && !hasSavedElibs) {
      openSettings('elibrary')
      return
    }
    const id = href.slice(1)
    const target = document.getElementById(id)
    if (!target) return
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' })
    // 키보드·화면 읽기 사용자도 그 칸에서 이어 가게 칸 제목으로 포커스(불러오는 중이면 제목이 없어 스크롤만)
    document.getElementById(`${id}-title`)?.focus({ preventScroll: true })
  }

  // --- 칸 내용 ---

  function libraryBody() {
    if (libSection?.reason === 'NON_STANDARD_ISBN' || !isValidIsbn13(isbn13)) {
      // 서점 내부 코드 등 표준 ISBN이 아님(통합 검색을 기다리지 않게 화면에서도 먼저 본다) — 조회 자체가 무의미해 '미보유'로 보이지 않게 이유를 말한다 (F1)
      return <SectionNotice>정식 ISBN이 없는 책이라 도서관 소장 여부를 조회할 수 없어요</SectionNotice>
    }
    return (
      <LibrarySection
        isbn13={isbn13}
        title={displayBook?.title ?? null}
        location={useLocation && userLatRef.current != null && userLonRef.current != null
          ? { lat: userLatRef.current, lon: userLonRef.current } : null}
        locationLoading={locLoading}
        onRequestLocation={handleGetLocation}
        onSummaryChange={setLibraryCardSummary}
      />
    )
  }

  function elibBody() {
    if (!displayBook) {
      // 전자도서관 검색은 제목·저자로 한다. 책 정보가 없으면 설정해도 검색할 수 없으므로 설정 버튼을 띄우지 않는다
      return <SectionNotice>책 정보를 확인하지 못해 전자도서관을 검색할 수 없어요</SectionNotice>
    }
    if (pendingELibraryIds) {
      // 옛 선택이 5곳을 넘어 아직 옮기지 못함 — 몰래 자르지 않고 고르게 한다(그동안 자동 검색 안 함)
      return (
        <div>
          <p className="text-body text-ink-700">전자도서관은 5곳까지 고를 수 있어요. 고른 {pendingELibraryIds.length}곳 중 남길 곳을 골라 주세요</p>
          <button
            type="button"
            onClick={() => openSettings('elibrary')}
            className="mt-3 min-h-11 px-5 rounded-xl bg-primary text-white text-meta font-bold hover:bg-primary-dark transition cursor-pointer"
          >
            남길 곳 고르기
          </button>
        </div>
      )
    }
    if (!hasSavedElibs) {
      return (
        <div>
          <p className="text-body text-ink-700">자주 쓰는 전자도서관을 고르면 이 책을 빌릴 수 있는지 바로 확인해 드려요</p>
          <button
            type="button"
            onClick={() => openSettings('elibrary')}
            className="mt-3 min-h-11 px-5 rounded-xl bg-primary text-white text-meta font-bold hover:bg-primary-dark transition cursor-pointer"
          >
            전자도서관 고르기
          </button>
        </div>
      )
    }
    if (elibError) {
      return (
        <div className="flex items-center justify-between gap-3">
          <p role="alert" className="text-meta text-status-danger">{elibError}</p>
          <button
            type="button"
            onClick={() => runElibSearch(savedElibIds, displayBook.title, displayBook.author)}
            className="inline-flex items-center gap-1.5 min-h-10 px-2 text-meta font-semibold text-primary hover:text-primary-dark cursor-pointer shrink-0"
          >
            <RefreshIcon size={14} strokeWidth={2} />
            다시 시도
          </button>
        </div>
      )
    }
    if (!elibResult) return <SectionNotice>내 전자도서관을 확인하고 있어요</SectionNotice>

    const sites = [...elibResult.results].sort(
      (a, b) => elibRank(a) - elibRank(b) || a.libraryName.localeCompare(b.libraryName, 'ko'),
    )
    const checked = sites.filter(r => ['ok', 'off'].includes(elibSiteStatus(r).tone)).length
    const available = sites.filter(r => elibSiteStatus(r).tone === 'ok').length
    // 하루 한도·검색 전 제외는 다시 해도 같으니, 다시 해서 될 수 있는 실패가 있을 때만 다시 시도를 권한다
    const canRetry = elibNoAnswer(elibResult) === 'RETRY'
    return (
      <>
        <div className="mb-3 space-y-1 text-meta text-ink-600">
          {checked > 0 && (
            <p>
              {sites.length}곳 중 <span className="font-bold text-ink-900">{available}곳 대출가능</span>
            </p>
          )}
          {elibNotices(elibResult).map(line => <p key={line}>{line}</p>)}
        </div>
        {canRetry && (
          <button
            type="button"
            onClick={() => runElibSearch(savedElibIds, displayBook.title, displayBook.author)}
            className="mb-3 w-full min-h-11 inline-flex items-center justify-center gap-1.5 rounded-xl bg-primary text-white text-meta font-bold hover:bg-primary-dark transition cursor-pointer"
          >
            <RefreshIcon size={14} strokeWidth={2} />
            다시 시도
          </button>
        )}
        <ul role="list" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-1">
          {sites.map(site => {
            const status = elibSiteStatus(site)
            return (
              <li key={site.libraryId} className="rounded-xl border border-ink-100 p-4">
                <div className="flex items-start justify-between gap-3">
                  <span className="min-w-0 text-body font-semibold text-ink-900">{site.libraryName}</span>
                  <StatusChip tone={status.tone}>{status.label}</StatusChip>
                </div>
                {site.books.length > 0 && (
                  <ul role="list" className="mt-2">
                    {site.books.map((b, i) => (
                      <li key={i} className="flex items-center gap-3 py-2 border-t border-ink-100 first:border-t-0">
                        {b.coverUrl && (
                          <img src={b.coverUrl} alt="" className="w-8 h-11 object-cover rounded shrink-0 ring-1 ring-black/5" />
                        )}
                        <div className="min-w-0 flex-1">
                          {isSafeUrl(b.detailUrl) ? (
                            <a
                              href={b.detailUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              data-out="elib"
                              className="text-meta font-semibold text-ink-900 hover:underline underline-offset-2 line-clamp-2"
                            >
                              {b.title}
                            </a>
                          ) : (
                            <span className="text-meta font-semibold text-ink-900 line-clamp-2">{b.title}</span>
                          )}
                          <p className="text-label text-ink-600 truncate">{b.author}</p>
                        </div>
                        {/* 한 권이면 사이트 칩과 같은 말이라 빼고, 여러 판본일 때만 판본마다 보인다 */}
                        {site.books.length > 1 && (
                          <span className={`text-label font-semibold shrink-0 ${b.available ? 'text-status-ok' : 'text-ink-600'}`}>
                            {b.available ? '대출가능' : '대출중'}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
        {elibResult.metadata.failures.length > 0 && (
          <div className="mt-3 rounded-xl border border-dashed border-ink-300 px-4 py-3">
            <p className="text-meta font-semibold text-ink-700 mb-1">조회하지 않은 곳</p>
            {elibResult.metadata.failures.map((f, i) => (
              <p key={i} className="text-label text-ink-600">
                {f.libraryName ?? `#${f.libraryId}`} · {f.reason}
              </p>
            ))}
          </div>
        )}
      </>
    )
  }

  function millieStatus() {
    if (!result) return <SectionNotice>구독 정보를 불러오지 못했어요</SectionNotice>
    if (subSection?.status === 'SKIPPED' && subSection.reason === 'NO_METADATA') {
      return <SectionNotice>책 정보를 확인하지 못해 구독 여부를 확인할 수 없어요</SectionNotice>
    }
    if (subSection?.status === 'SKIPPED' && subSection.reason === 'DAILY_LIMIT') {
      return <SectionNotice>오늘 이용이 많아 밀리의서재 정보를 불러올 수 없어요. 내일 다시 시도해 주세요</SectionNotice>
    }
    if (subSection?.status === 'FAILED') {
      return <SectionNotice>밀리의서재 정보를 불러오지 못했어요. 잠시 뒤 다시 시도해 주세요</SectionNotice>
    }
    if (subSection?.status !== 'SUCCESS') return <SectionNotice>밀리의서재 정보를 불러오지 못했어요</SectionNotice>

    const millie = result.subscription.millie
    if (!millie.available) return <SectionNotice>밀리의서재에는 없어요</SectionNotice>
    return (
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-body font-semibold text-ink-900">밀리의서재</span>
        <StatusChip tone="ok">{formatLabel(millie.format)} 있음</StatusChip>
        {isSafeUrl(millie.detailUrl) && (
          <ExternalButton href={millie.detailUrl} label="밀리에서 보기 (새 창)" out="millie" className="sm:ml-auto">
            밀리에서 보기
          </ExternalButton>
        )}
      </div>
    )
  }

  // 밀리 결과와 따로 그린다 — 밀리 조회가 실패해도 다른 서비스로 넘어갈 길이 남아야 한다.
  // 있음/없음을 확인하지 않은 링크라 '찾아보기'로만 말한다
  function subscriptionBody() {
    const links = (result?.subscription.searchLinks ?? []).filter(link => isSafeUrl(link.url))
    return (
      <div className="flex flex-col gap-3">
        {millieStatus()}
        {links.length > 0 && (
          <div className="border-t border-ink-100 pt-3">
            <p className="text-meta font-semibold text-ink-700">다른 구독 서비스에서 찾아보기</p>
            <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
              {links.map(link => (
                <a
                  key={link.name}
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-out="sub"
                  aria-label={`${link.name}에서 찾아보기 (새 탭)`}
                  className="inline-flex items-center gap-0.5 min-h-9 text-label font-semibold text-primary hover:text-primary-dark hover:underline underline-offset-2"
                >
                  {link.name}에서 찾아보기
                  <ExternalIcon size={14} />
                </a>
              ))}
            </div>
            <p className="mt-1 text-meta text-ink-600">책이 있는지는 각 서비스에서 확인해 주세요</p>
          </div>
        )}
      </div>
    )
  }

  const usedUrl = isSafeUrl(usedBookProductUrl)
    ? usedBookProductUrl
    : `https://www.aladin.co.kr/shop/UsedShop/wuseditemall.aspx?ISBN=${encodeURIComponent(searchResult?.book.isbn13 ?? isbn13)}`

  function buyBody() {
    const newBook = result?.newBook
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-1">
        <div className="rounded-xl border border-ink-100 p-4 flex flex-col gap-3">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-meta font-semibold text-ink-700">새 책 · YES24</span>
            {newBook && !newBookNotice && (
              <span className="text-heading font-bold text-ink-900 tabular-nums">{newBook.price.toLocaleString()}원</span>
            )}
          </div>
          {!result ? (
            <p className="text-meta text-ink-600">가격 정보를 불러오지 못했어요</p>
          ) : newBookNotice ? (
            <p className="text-meta text-ink-600">{newBookNotice}</p>
          ) : newBook ? (
            <>
              {isSafeUrl(newBook.productUrl) && (
                <ExternalButton primary href={newBook.productUrl} label="YES24에서 보기 (새 창)" out="yes24">
                  YES24에서 보기
                </ExternalButton>
              )}
              {/* YES24 운영 안내: 데이터를 노출하는 화면에 출처 표기 */}
              <p className="text-caption text-ink-600 text-right">가격 정보 제공: YES24</p>
            </>
          ) : (
            <p className="text-meta text-ink-600">YES24에 판매 정보가 없어요</p>
          )}
        </div>
        {usedSection?.reason !== 'NON_STANDARD_ISBN' && (
          <div className="rounded-xl border border-ink-100 p-4 flex flex-col gap-3">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-meta font-semibold text-ink-700">중고 · 알라딘</span>
              <span className="text-label text-ink-600">가격은 알라딘에서 확인</span>
            </div>
            <ExternalButton href={usedUrl} label="알라딘에서 보기 (새 창, 중고 목록)" out="aladin">
              알라딘에서 보기
            </ExternalButton>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="mx-auto max-w-content px-4 py-6 md:px-6 md:py-8">
      <BookPanel
        isbn13={isbn13}
        book={displayBook}
        bookNotice={bookInfoNotice}
        summary={summary}
        notice={ebookOnly ? '전자책이라 전자도서관·구독 정보만 보여 드려요' : null}
        location={{
          granted: useLocation,
          loading: locLoading,
          error: locError,
          needed: locationNeeded,
          onRequest: handleGetLocation,
        }}
        onReset={onReset}
        onNavigate={handleSummaryNavigate}
      />

      <div className="mt-7 md:mt-9 pb-10">
        {searchError && (
          <div role="alert" className="mb-4 flex items-center justify-between gap-3 rounded-2xl bg-status-danger-soft px-4 py-3">
            <p className="text-meta text-status-danger">{searchError}</p>
            <button
              type="button"
              onClick={() => runSearch()}
              className="inline-flex items-center gap-1.5 min-h-10 px-2 text-meta font-semibold text-primary-dark hover:underline cursor-pointer shrink-0"
            >
              <RefreshIcon size={14} strokeWidth={2} />
              다시 시도
            </button>
          </div>
        )}

        {/* grid-cols-1을 빼면 모바일 열이 내용의 최소 폭(한 줄 고정 주소 등)만큼 커져 화면 밖으로 잘린다.
            grid-cols-1은 minmax(0, 1fr)라 열을 화면 폭 안에 묶는다 — 안쪽 grid(전자도서관·새 책 카드)도 같은 이유 */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 lg:gap-6 lg:items-start">
        <div className="space-y-4">
        {/* ==================== 빌리기 ==================== */}
        <GroupHeading title="빌리기" desc="무료로 빌릴 수 있는 곳" />
        {/* 통합 검색을 기다리지 않는다 — 도서관 칸이 배치로 따로 찾는다 */}
        {shows('library') && (
          <DetailSection
            id="library"
            icon={<LibraryIcon size={20} />}
            title="공공도서관"
            aside={
              <span className="inline-flex items-center gap-1 text-label text-ink-600">
                <ClockIcon size={14} />
                어제 기준
              </span>
            }
          >
            {libraryBody()}
          </DetailSection>
        )}

        {elibLoading || (!displayBook && !bookInfoNotice) ? (
          <SectionSkeleton id="elibrary" rows={2} />
        ) : (
          <DetailSection
            id="elibrary"
            icon={<TabletIcon size={20} />}
            title="전자도서관"
            aside={
              displayBook && hasSavedElibs ? (
                <button
                  type="button"
                  onClick={() => openSettings('elibrary')}
                  className="inline-flex items-center gap-1 min-h-10 px-2 -mr-2 text-meta font-semibold text-ink-700 hover:text-ink-900 cursor-pointer"
                >
                  <SettingsIcon size={16} />
                  내 전자도서관
                </button>
              ) : undefined
            }
          >
            {elibBody()}
          </DetailSection>
        )}

        </div>
        <div className="space-y-4">
        {/* ==================== 읽기 ==================== */}
        <GroupHeading title="읽기" desc="구독으로 바로 읽기" />
        {searchLoading ? (
          <SectionSkeleton id="subscription" rows={1} />
        ) : (
          <DetailSection id="subscription" icon={<HeadphonesIcon size={20} />} title="구독">
            {subscriptionBody()}
          </DetailSection>
        )}

        {/* ==================== 사기 ==================== */}
        {shows('buy') && (
          <>
            <GroupHeading title="사기" desc="새 책 · 중고 · 가까운 매장" />
            {searchLoading ? (
              <SectionSkeleton id="buy" rows={2} />
            ) : (
              <DetailSection id="buy" icon={<BookIcon size={20} />} title="새 책 · 중고">
                {buyBody()}
              </DetailSection>
            )}
          </>
        )}

        {/* 검색 중에도 둔다 — 위치를 허용하면 매장 요청이 다시 검색을 기다리지 않고 바로 나간다 */}
        {shows('stores') && usedSection?.reason !== 'NON_STANDARD_ISBN' && (
          <DetailSection id="stores" icon={<StoreIcon size={20} />} title="가까운 알라딘 중고매장">
            {/* ISBN·위치가 바뀌면 다시 마운트 — 이전 목록이 새 조건에서 한 프레임이라도 보이지 않게 */}
            <OffStoreList
              key={`${isbn13}:${userLatRef.current}:${userLonRef.current}`}
              isbn13={searchResult?.book.isbn13 ?? isbn13}
              lat={userLatRef.current}
              lon={userLonRef.current}
            />
          </DetailSection>
        )}

        </div>
        </div>
        <p className="pt-6 text-caption text-ink-600">
          {/* 전자책 화면엔 정보나루(도서관)·YES24(새 책) 칸이 없다 */}
          정보 제공: {ebookOnly ? '밀리의서재 · 각 전자도서관' : '도서관 정보나루 · YES24 · 밀리의서재 · 각 전자도서관'}
        </p>
        <FeedbackButton source="DETAIL" />
      </div>

    </div>
  )
}
