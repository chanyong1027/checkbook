import { useState, useRef, useEffect, useCallback } from 'react'
import { searchBooks } from '../api'
import { toUserMessage } from '../api/errors.ts'
import { sendActivity } from '../utils/beacon.ts'
import type { BookCandidate } from '../types'
import {
  FORMAT_FILTER_KEY,
  HIDDEN_PAGE_STREAK_LIMIT,
  PAPER_ONLY_LEGACY_KEY,
  formatView,
  isEbookCode,
  nextHiddenStreak,
  carriedFormatFilter,
  parseFormatFilter,
  type FormatFilter,
} from '../utils/ebook.ts'
import { FeaturedBooksSection } from './FeaturedBooksSection'
import {
  BookIcon,
  ChevronRightIcon,
  CloseIcon,
  HeadphonesIcon,
  LibraryIcon,
  SearchIcon,
  SpinnerIcon,
  StoreIcon,
  TabletIcon,
} from './shared/icons'

interface Props {
  onSelect: (book: BookCandidate) => void
}

const HISTORY_KEY = 'checkbook_history'
const MAX_HISTORY = 6
const PAGE_SIZE = 10

function getHistory(): string[] {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]')
  } catch {
    return []
  }
}

// 저장소를 막은 브라우저에서는 최근 검색을 남기지 못할 뿐, 검색은 그대로 된다
function saveHistory(query: string) {
  try {
    const prev = getHistory().filter(q => q !== query)
    localStorage.setItem(HISTORY_KEY, JSON.stringify([query, ...prev].slice(0, MAX_HISTORY)))
  } catch {
    /* 최근 검색 없이 진행 */
  }
}

// '종이책' 거르기는 이 브라우저에 기억한다 — 상세에서 돌아오거나 다음에 검색해도 그대로(도서관을 찾는 사람이 매번 고르지 않게).
// '전자책'은 지금 검색에만(utils/ebook.ts carriedFormatFilter)
function readFormatFilter(): FormatFilter {
  try {
    return parseFormatFilter(localStorage.getItem(FORMAT_FILTER_KEY), localStorage.getItem(PAPER_ONLY_LEGACY_KEY))
  } catch {
    return 'all'
  }
}

function saveFormatFilter(filter: FormatFilter) {
  try {
    localStorage.setItem(FORMAT_FILTER_KEY, carriedFormatFilter(filter))
    localStorage.removeItem(PAPER_ONLY_LEGACY_KEY)
  } catch {
    /* 이번 화면에서만 적용 */
  }
}

const FORMAT_LABEL: Record<FormatFilter, string> = { all: '전체', paper: '종이책', ebook: '전자책' }

// 출판 연도만(판본 구분용). 형식이 낯설면 표시하지 않는다
function publishedYear(publishedAt: string): string | null {
  const m = publishedAt?.match(/^(\d{4})/)
  return m ? m[1] : null
}

function BookCover({ src }: { src?: string }) {
  if (src) {
    return (
      <img
        src={src}
        alt=""
        loading="lazy"
        className="w-[60px] h-[87px] object-cover rounded-md shrink-0 ring-1 ring-black/5 shadow-sm"
      />
    )
  }
  return (
    <div className="w-[60px] h-[87px] bg-ink-50 rounded-md shrink-0 flex items-center justify-center text-ink-300">
      <BookIcon size={20} />
    </div>
  )
}

function BookRowSkeleton() {
  return (
    <div className="flex gap-4 p-4 bg-white rounded-2xl border border-ink-100 animate-pulse">
      <div className="w-[60px] h-[87px] bg-ink-100 rounded-md shrink-0" />
      <div className="flex-1 self-center space-y-2">
        <div className="h-4 bg-ink-100 rounded w-3/4" />
        <div className="h-3.5 bg-ink-100 rounded w-1/2" />
        <div className="h-3.5 bg-ink-100 rounded w-1/3" />
      </div>
    </div>
  )
}

// 홈 첫 화면에서 '한 번에 확인하는 곳'을 알린다(상세 화면의 칸 순서와 같게)
const SOURCES = [
  { label: '근처 공공도서관 소장·대출', short: '근처 도서관', Icon: LibraryIcon },
  { label: '내 전자도서관 대출', short: '전자도서관', Icon: TabletIcon },
  { label: '밀리의서재 구독', short: '밀리의서재', Icon: HeadphonesIcon },
  { label: '새 책 가격 · 중고 · 가까운 매장', short: '새 책 · 중고', Icon: StoreIcon },
]

const SEARCH_CACHE_KEY = 'cb_search_cache'
const SEARCH_CACHE_MAX_ITEMS = 30

interface SearchCache {
  query: string
  results: BookCandidate[]
  page: number
  isEnd: boolean
  totalCount: number | null
  /** 이 검색에서 고른 거르기. 상세에서 돌아왔을 때 같은 검색이면 '전자책'도 유지한다(다음 검색엔 carriedFormatFilter) */
  formatFilter: FormatFilter | null
}

const CANDIDATE_STRING_FIELDS = ['title', 'author', 'publisher', 'isbn13', 'coverUrl', 'publishedAt'] as const

// 화면이 쓰는 필드가 모두 문자열인 항목만(손상되거나 예전 형식의 캐시가 화면을 깨뜨리지 않게)
function isCachedCandidate(v: unknown): v is BookCandidate {
  if (!v || typeof v !== 'object') return false
  const b = v as Record<string, unknown>
  return CANDIDATE_STRING_FIELDS.every(key => typeof b[key] === 'string')
}

// 저장소를 막은 브라우저(사파리 사생활 보호 등)는 접근 자체가 예외를 던진다 — 지우기 실패도 삼킨다
function dropSearchCache() {
  try {
    sessionStorage.removeItem(SEARCH_CACHE_KEY)
  } catch {
    /* 캐시 없이 진행 */
  }
}

// 상세에서 뒤로 왔을 때의 검색 결과. 첫 렌더 전에 읽어야 큰 소개가 한 번 그려졌다가 접히는 깜빡임이 없다.
// 렌더 중에 불리므로 어떤 경우에도 예외를 밖으로 내보내지 않는다(내보내면 검색 화면 전체가 깨진다)
function readSearchCache(): SearchCache | null {
  let raw: string | null
  try {
    raw = sessionStorage.getItem(SEARCH_CACHE_KEY)
  } catch {
    return null
  }
  if (!raw) return null
  try {
    const cache = JSON.parse(raw)
    if (!cache || typeof cache.query !== 'string' || !Array.isArray(cache.results)) {
      dropSearchCache()
      return null
    }
    const safeResults = (cache.results as unknown[]).filter(isCachedCandidate).slice(0, SEARCH_CACHE_MAX_ITEMS)
    const safePage = Number.isInteger(cache.page) && cache.page >= 1 ? cache.page : 1
    const totalCount = Number.isInteger(cache.totalCount) && cache.totalCount >= safeResults.length ? cache.totalCount : null
    const formatFilter = cache.formatFilter === 'all' || cache.formatFilter === 'paper' || cache.formatFilter === 'ebook' ? cache.formatFilter : null
    return { query: cache.query, results: safeResults, page: safePage, isEnd: cache.isEnd === true, totalCount, formatFilter }
  } catch {
    dropSearchCache()
    return null
  }
}

export function BookSearchStep({ onSelect }: Props) {
  const [cached] = useState(readSearchCache)
  const [query, setQuery] = useState(cached?.query ?? '')
  const [results, setResults] = useState<BookCandidate[]>(cached?.results ?? [])
  const [page, setPage] = useState(cached?.page ?? 1)
  const [isEnd, setIsEnd] = useState(cached?.isEnd ?? false)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null)
  const [emptyHint, setEmptyHint] = useState(false)
  const [totalCount, setTotalCount] = useState<number | null>(cached?.totalCount ?? null)
  const [submittedQuery, setSubmittedQuery] = useState(cached?.query ?? '')
  const [searched, setSearched] = useState(cached !== null)
  const [history, setHistory] = useState<string[]>(getHistory)
  const [formatFilter, setFormatFilter] = useState<FormatFilter>(() => cached?.formatFilter ?? readFormatFilter())
  // 요청이 오가는 중에 거르기를 바꿔도 응답 처리가 최신 값을 쓰게(연속 수 계산). 바꾸는 곳(chooseFormat·doSearch)이 함께 갱신한다
  const formatFilterRef = useRef(formatFilter)
  // 보이는 행 없이 받은 쪽의 연속 수(utils/ebook.ts nextHiddenStreak). 상한에 닿으면 자동으로 더 받지 않는다
  const [hiddenStreak, setHiddenStreak] = useState(0)
  const currentQueryRef = useRef(cached?.query ?? '')
  const sentinelRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const searchRequestRef = useRef(0)

  // 처음 열 때만 검색칸에 포커스(autoFocus는 폼이 다시 그려질 때마다 포커스를 옮겨 모바일 키보드를 다시 띄운다).
  // 상세에서 뒤로 와 결과를 복원할 때는 옮기지 않는다
  useEffect(() => {
    if (!cached) inputRef.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Save cache when search state changes
  useEffect(() => {
    if (!searched) return
    try {
      sessionStorage.setItem(SEARCH_CACHE_KEY, JSON.stringify({
        query: currentQueryRef.current,
        results: results.slice(0, SEARCH_CACHE_MAX_ITEMS),
        page: Math.min(page, Math.ceil(SEARCH_CACHE_MAX_ITEMS / PAGE_SIZE) + 1),
        isEnd: results.length <= SEARCH_CACHE_MAX_ITEMS ? isEnd : false,
        totalCount,
        formatFilter,
      }))
    } catch {
      // quota exceeded — ignore
    }
  }, [results, query, page, isEnd, searched, totalCount, formatFilter])

  async function doSearch(q: string) {
    if (!q.trim()) return
    setEmptyHint(false)
    dropSearchCache()
    currentQueryRef.current = q.trim()
    const requestId = ++searchRequestRef.current
    setSubmittedQuery(q.trim())
    setLoadMoreError(null)
    setTotalCount(null)
    setLoadingMore(false)
    setLoading(true)
    setError(null)
    setSearched(false)
    setResults([])
    setPage(1)
    setIsEnd(false)
    setHiddenStreak(0)
    // '전자책'은 지금 검색에만 — 새 검색은 이어 갈 값(종이책·전체)으로 시작한다(utils/ebook.ts carriedFormatFilter)
    const carried = carriedFormatFilter(formatFilterRef.current)
    formatFilterRef.current = carried
    setFormatFilter(carried)
    try {
      sendActivity('search') // 활성 신호. 검색어는 싣지 않는다
      const res = await searchBooks(q.trim(), 1, PAGE_SIZE)
      if (searchRequestRef.current !== requestId) return
      setResults(res.items)
      setHiddenStreak(nextHiddenStreak(0, res.items, formatFilterRef.current))
      setTotalCount(res.pagination.totalCount)
      setIsEnd(res.pagination.isEnd)
      setPage(2)
      setSearched(true)
      saveHistory(q.trim())
      setHistory(getHistory())
    } catch (err) {
      if (searchRequestRef.current === requestId) setError(toUserMessage(err, '책을 검색하지 못했어요. 잠시 뒤 다시 시도해 주세요'))
    } finally {
      if (searchRequestRef.current === requestId) setLoading(false)
    }
  }

  const loadMore = useCallback(async () => {
    const q = currentQueryRef.current
    if (!q || loadingMore || isEnd) return
    const requestId = searchRequestRef.current
    setLoadMoreError(null)
    setLoadingMore(true)
    try {
      const res = await searchBooks(q, page, PAGE_SIZE)
      if (searchRequestRef.current !== requestId) return
      setResults(prev => [...prev, ...res.items])
      setHiddenStreak(prev => nextHiddenStreak(prev, res.items, formatFilterRef.current))
      setTotalCount(res.pagination.totalCount)
      setIsEnd(res.pagination.isEnd)
      setPage(prev => prev + 1)
    } catch (err) {
      if (searchRequestRef.current === requestId) setLoadMoreError(toUserMessage(err, '책을 더 불러오지 못했어요. 다시 시도해 주세요'))
    } finally {
      if (searchRequestRef.current === requestId) setLoadingMore(false)
    }
  }, [page, isEnd, loadingMore])

  // IntersectionObserver: sentinel이 보이면 다음 페이지 로드
  useEffect(() => {
    const sentinel = sentinelRef.current
    if (!sentinel || loadMoreError || loading) return

    const observer = new IntersectionObserver(
      entries => {
        if (entries[0].isIntersecting) {
          loadMore()
        }
      },
      { threshold: 0.1 }
    )

    observer.observe(sentinel)
    return () => observer.disconnect()
    // hiddenStreak·formatFilter: 멈춤(autoLoadPaused)이 풀려 끝 감지 칸이 다시 생기면 관찰을 다시 붙인다 —
    // 빠지면 멈춘 뒤 거르기를 바꿨을 때 회색 자리만 남고 더 불러오지 않는다(리뷰 재확인에서 잡음)
  }, [loadMore, loadMoreError, loading, hiddenStreak, formatFilter])

  async function handleSearch(e: React.FormEvent) {
    e.preventDefault()
    // 빈 칸이어도 버튼은 살려 둔다(흐린 버튼은 고장 난 것처럼 보인다) — 누르면 무엇을 넣을지 알려 준다
    if (!query.trim()) {
      setEmptyHint(true)
      inputRef.current?.focus()
      return
    }
    doSearch(query)
  }

  function handleHistoryClick(q: string) {
    setQuery(q)
    doSearch(q)
  }

  function clearHistory() {
    try {
      localStorage.removeItem(HISTORY_KEY)
    } catch {
      /* 지우지 못해도 화면에서는 비운다 */
    }
    setHistory([])
  }

  function chooseFormat(filter: FormatFilter) {
    formatFilterRef.current = filter
    setFormatFilter(filter)
    saveFormatFilter(filter)
    setHiddenStreak(0)
  }

  function resumeLoading() {
    setHiddenStreak(0)
    loadMore()
  }

  // 검색을 시작하면 큰 소개를 접고 검색칸만 위에 남긴다
  const compact = searched || loading || results.length > 0 || error !== null
  // 전자책 구분은 480 코드만 확실하다(utils/ebook.ts). 다 숨겨져도 끝 감지 칸이 보여 다음 쪽을 이어 받는다
  const view = formatView(results, formatFilter)
  // 거르기는 불러온 목록에 전자책이 있을 때만. 고른 상태(전체 아님)면 전자책이 없어도 남겨 '전체'로 돌아갈 수 있게
  const showFormatFilter = searched && (view.hasEbooks || formatFilter !== 'all')
  const autoLoadPaused = formatFilter !== 'all' && !isEnd && hiddenStreak >= HIDDEN_PAGE_STREAK_LIMIT
  const otherFormat = formatFilter === 'ebook' ? '종이책' : '전자책'

  const searchForm = (
    <form onSubmit={handleSearch} role="search" className="flex gap-2" aria-busy={loading}>
      <div className="flex-1 relative">
        <span className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-ink-500">
          <SearchIcon size={20} />
        </span>
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={e => {
            setQuery(e.target.value)
            setEmptyHint(false)
          }}
          placeholder="책 제목, 저자, ISBN"
          aria-label="책 검색"
          aria-describedby={emptyHint ? 'search-empty-hint' : undefined}
          className="w-full h-12 md:h-14 pl-11 pr-11 rounded-2xl border-[1.5px] border-ink-900 bg-white text-ink-900
            text-body md:text-body-lg placeholder:text-ink-500
            focus:outline-none focus:border-primary focus:ring-4 focus:ring-accent/30 transition"
          maxLength={200}
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery('')}
            aria-label="검색어 지우기"
            className="absolute right-1 top-1/2 -translate-y-1/2 w-11 h-11 flex items-center justify-center
              text-ink-500 hover:text-ink-900 cursor-pointer"
          >
            <CloseIcon size={18} strokeWidth={2} />
          </button>
        )}
      </div>
      <button
        type="submit"
        disabled={loading}
        aria-label="검색"
        className="h-12 md:h-14 min-w-12 md:min-w-0 md:px-7 bg-primary text-white rounded-2xl font-bold text-body-lg
          hover:bg-primary-dark transition disabled:opacity-40 disabled:cursor-not-allowed
          flex items-center justify-center gap-1.5 cursor-pointer"
      >
        {loading ? <SpinnerIcon size={20} strokeWidth={2.2} /> : <SearchIcon size={20} strokeWidth={2.2} className="md:hidden" />}
        <span className="hidden md:inline">검색</span>
      </button>
    </form>
  )

  const emptyHintText = emptyHint && (
    <p id="search-empty-hint" role="alert" className="mt-2 text-meta text-status-danger">
      책 제목, 저자 또는 ISBN을 입력해 주세요
    </p>
  )

  const historyChips = !searched && history.length > 0 && (
    <div className="mt-5">
      <div className="flex items-center justify-between mb-1">
        <span className="text-label font-semibold text-ink-600">최근 검색</span>
        <button
          onClick={clearHistory}
          className="min-h-10 px-2 -mr-2 text-label text-ink-600 hover:text-ink-900 cursor-pointer"
        >
          전체 삭제
        </button>
      </div>
      <div className="flex flex-wrap gap-2">
        {history.map(q => (
          <button
            key={q}
            onClick={() => handleHistoryClick(q)}
            className="min-h-10 px-4 rounded-full bg-white border border-ink-200 text-meta text-ink-700
              hover:border-ink-500 hover:text-ink-900 transition cursor-pointer"
          >
            {q}
          </button>
        ))}
      </div>
    </div>
  )

  return (
    <div>
      {/* 검색 폼은 늘 같은 자리에 둔다 — 큰 소개를 접고 펼 때 폼이 새로 만들어지면 입력 상태·포커스가 흔들린다 */}
      <section className="bg-white border-b border-ink-100">
        <div className="mx-auto max-w-content px-4 md:px-6">
          <div className={compact ? 'py-4 md:py-5' : 'max-w-[800px] mx-auto py-8 md:py-12'}>
            <div>
              {!compact && (
                <>
                  <h1 className="max-w-[660px] text-display md:text-[2.75rem] md:leading-[1.25] font-bold tracking-tight text-ink-900">읽고 싶은 책, 어디서 읽을까요?</h1>
                  <p className="mt-3 text-body md:text-body-lg text-ink-600">
                    도서관에서 빌릴지, 구독으로 읽을지, 구매할지 한 번에 찾아보세요.
                  </p>
                </>
              )}
              <div className={compact ? 'max-w-2xl' : 'mt-6'}>
                {searchForm}
                {emptyHintText}
              </div>
              {!compact && (
                <>
                  <ul role="list" className="mt-4 flex flex-wrap gap-x-5 gap-y-2" aria-label="한 번에 확인하는 곳">
                    {SOURCES.map(({ short, Icon }) => (
                      <li key={short} className="inline-flex items-center gap-1.5 text-label md:text-meta text-ink-600">
                        <Icon size={15} />
                        {short}
                      </li>
                    ))}
                  </ul>
                  <div className="max-w-2xl">{historyChips}</div>
                </>
              )}
            </div>

          </div>
        </div>
      </section>

      <div className="mx-auto max-w-content px-4 md:px-6 py-6 md:py-10">
        {error && (
          <div role="alert" className="p-4 mb-6 bg-status-danger-soft rounded-2xl text-status-danger text-meta">
            {error}
            <button type="button" onClick={() => doSearch(submittedQuery)} className="mt-2 min-h-11 block font-semibold underline underline-offset-4 cursor-pointer">다시 검색하기</button>
          </div>
        )}

        {/* 추천(검색 전에만) */}
        {!searched && !loading && !error && <FeaturedBooksSection onSelect={onSelect} />}

        {compact && (
          <div className="mb-5">
            {/* 알림 영역은 제목·권수 줄만 — 토글이 안에 있으면 누를 때마다 제목부터 통째로 다시 읽힌다 */}
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2" aria-live="polite" aria-atomic="true">
              <h1 className="min-w-0 flex-1 text-title md:text-heading font-bold text-ink-900 break-words">‘{submittedQuery}’ 검색 결과</h1>
              <span className="text-meta text-ink-600 tabular-nums">{loading ? '찾고 있어요' : error ? '검색을 완료하지 못했어요' : totalCount != null ? `${totalCount.toLocaleString()}권` : `${results.length}권 불러옴`}</span>
            </div>
            {/* 거르기(시안 build/mockup-ebook-filter.html '30px + 눌리는 영역 40px'):
                아래 끝을 안내 문구 글자의 아래 끝에 맞춘다 — text-meta(14px/20px) 줄 상자 아래 끝은 글자보다 3px 아래라
                items-end + mb-[3px](Pretendard 실측). 보이는 키 30px(칸 26px), 눌리는 높이는 칸마다 위아래 7px 넓혀 40px */}
            {/* 안내 문구 폭이 10rem보다 좁아지는 작은 화면(실측: 360px 이하는 내려가고 375px부터 같은 줄)에서는 토글만 다음 줄 오른쪽으로 내린다 —
                같은 줄에 두면 안내가 4줄로 접힌다(320px 실측) */}
            <div className="mt-1.5 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
              <p className="min-w-0 flex-1 basis-[10rem] break-keep text-meta text-ink-600">표지·저자·출판연도를 확인하고 원하는 판본을 선택하세요.</p>
              {showFormatFilter && (
                <div role="group" aria-label="종이책·전자책 거르기" className="mb-[3px] ml-auto inline-flex shrink-0 gap-0.5 rounded-full bg-ink-50 p-0.5 shadow-[inset_0_0_0_1px_theme(colors.ink.100)]">
                  {(['all', 'paper', 'ebook'] as const).map(k => (
                    <button
                      key={k}
                      type="button"
                      aria-pressed={formatFilter === k}
                      onClick={() => chooseFormat(k)}
                      className={`relative min-h-[26px] whitespace-nowrap rounded-full px-[11px] text-label font-semibold transition-colors cursor-pointer after:absolute after:inset-x-0 after:-inset-y-[7px] after:content-[''] ${
                        formatFilter === k
                          ? 'bg-white text-ink-900 shadow-[0_1px_2px_rgba(25,31,40,0.12),0_0_0_1px_theme(colors.ink.200)]'
                          : 'text-ink-600 hover:text-ink-900'
                      }`}
                    >
                      {FORMAT_LABEL[k]}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {loading && results.length === 0 && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <BookRowSkeleton />
            <BookRowSkeleton />
            <BookRowSkeleton />
            <BookRowSkeleton />
          </div>
        )}

        {searched && results.length === 0 && (
          <div className="text-center py-16">
            <div className="w-14 h-14 bg-ink-50 rounded-2xl flex items-center justify-center mx-auto mb-3 text-ink-400">
              <SearchIcon size={24} />
            </div>
            <p className="text-body text-ink-700">검색 결과가 없어요</p>
            <p className="mt-1 text-meta text-ink-600">제목을 짧게 줄이거나 ISBN으로 찾아보세요</p>
          </div>
        )}

        {/* 결과: 모바일 1열, PC 2열. 같은 책의 여러 판본을 고를 수 있게 제목 2줄 + 저자·출판사·연도 */}
        {results.length > 0 && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {view.visible.map(book => {
              const year = publishedYear(book.publishedAt)
              const ebook = isEbookCode(book.isbn13)
              return (
                <button
                  key={book.isbn13}
                  onClick={() => onSelect(book)}
                  className="w-full flex gap-4 p-4 bg-white rounded-2xl border border-ink-100
                    hover:border-ink-300 hover:shadow-sm transition text-left cursor-pointer group"
                >
                  <BookCover src={book.coverUrl} />
                  <div className="flex-1 min-w-0 self-center">
                    <p className="text-body font-semibold text-ink-900 line-clamp-2 group-hover:underline underline-offset-2">
                      {book.title}
                    </p>
                    <p className="mt-1 text-meta text-ink-600 truncate">{book.author}</p>
                    <p className="text-meta text-ink-500 truncate">
                      {ebook && (
                        <span className="mr-1.5 inline-flex items-center rounded px-1.5 text-label font-semibold text-ink-700 bg-ink-50 ring-1 ring-ink-200">
                          전자책
                        </span>
                      )}
                      {[book.publisher, year].filter(Boolean).join(' · ')}
                    </p>
                  </div>
                  <span className="self-center text-ink-300 group-hover:text-ink-600 transition shrink-0">
                    <ChevronRightIcon size={18} strokeWidth={2} />
                  </span>
                </button>
              )
            })}

            {isEnd && view.visible.length === 0 && (
              <p className="col-span-full text-center text-meta text-ink-600 py-6">
                {FORMAT_LABEL[formatFilter]} 결과가 없어요. ‘전체’를 누르면 {otherFormat} {view.hidden}권이 보여요
              </p>
            )}

            {autoLoadPaused && !loadMoreError && (
              <div className="col-span-full rounded-xl border border-ink-200 bg-white p-4 text-meta text-center">
                <p className="text-ink-700">{otherFormat}만 이어져서 더 불러오기를 멈췄어요</p>
                <button type="button" disabled={loadingMore} onClick={resumeLoading} className="mt-1 min-h-11 font-semibold text-primary underline underline-offset-4 cursor-pointer disabled:opacity-50">{loadingMore ? '불러오는 중' : '더 찾아보기'}</button>
              </div>
            )}

            {/* Sentinel + 로딩 표시 */}
            {!isEnd && !loadMoreError && !autoLoadPaused && (
              <div ref={sentinelRef} className="col-span-full py-2">
                {loadingMore ? (
                  <div className="flex justify-center py-2 text-ink-400">
                    <SpinnerIcon size={20} strokeWidth={2.2} />
                  </div>
                ) : (
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                    <BookRowSkeleton />
                    <BookRowSkeleton />
                  </div>
                )}
              </div>
            )}

            {loadMoreError && (
              <div className="col-span-full rounded-xl border border-ink-200 bg-white p-4 text-meta">
                <p role="alert" className="text-ink-700">{loadMoreError}</p>
                <button type="button" disabled={loadingMore} onClick={loadMore} className="mt-1 min-h-11 font-semibold text-primary underline underline-offset-4 cursor-pointer disabled:opacity-50">{loadingMore ? '불러오는 중' : '다시 불러오기'}</button>
              </div>
            )}

            {isEnd && results.length > PAGE_SIZE && view.visible.length > 0 && (
              <p className="col-span-full text-center text-label text-ink-600 py-3">
                {/* 카카오는 전체 수(total_count)보다 적게 넘겨 볼 수 있다 — 끝났는데 남았으면 검색어를 좁히라고 안내 */}
                {totalCount != null && totalCount > results.length
                  ? '결과가 많아 여기까지 보여 드려요. 검색어를 더 자세히 입력해 보세요'
                  : '모든 결과를 불러왔어요'}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
