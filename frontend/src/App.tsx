import { useState, useEffect, useRef, type MouseEvent } from 'react'
import type { BookCandidate } from './types'
import { BookSearchStep } from './components/BookSearchStep'
import { BookDetailPage } from './components/BookDetailPage'
import { ChevronLeftIcon, SettingsIcon } from './components/shared/icons'
import { PreferencesProvider, usePreferences } from './preferences/PreferencesContext'
import { CONTACT_EMAIL, PrivacyPage } from './components/PrivacyPage'
import { FeedbackButton, FeedbackProvider } from './components/feedback/FeedbackButton'
import { PRIVACY_PATH, isPlainLeftClick, parseRoute, type Route } from './route.ts'

const SEARCH_CACHE_KEY = 'cb_search_cache'
const BOOK_FALLBACK_KEY = 'cb_book'

function isBookCandidate(value: unknown): value is BookCandidate {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return (
    typeof v.title === 'string' &&
    typeof v.author === 'string' &&
    typeof v.publisher === 'string' &&
    typeof v.isbn13 === 'string' &&
    typeof v.coverUrl === 'string' &&
    typeof v.publishedAt === 'string'
  )
}

function loadBookFromState(isbn: string): BookCandidate | null {
  const stateBook = (window.history.state as { book?: unknown } | null)?.book
  if (isBookCandidate(stateBook) && stateBook.isbn13 === isbn) return stateBook

  // sessionStorage fallback (refresh-resilience)
  try {
    const raw = sessionStorage.getItem(BOOK_FALLBACK_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    if (isBookCandidate(parsed) && parsed.isbn13 === isbn) return parsed
  } catch {
    /* ignore */
  }
  return null
}

/** 헤더의 '내 도서관' — 홈·상세 어디서나 같은 설정 화면을 연다 */
function MyLibraryButton() {
  const { openSettings } = usePreferences()
  return (
    <button
      type="button"
      onClick={() => openSettings()}
      className="inline-flex items-center gap-1.5 min-h-11 px-3 -mr-3 rounded-xl text-meta font-semibold text-ink-700 hover:bg-ink-50 hover:text-ink-900 transition cursor-pointer"
    >
      <SettingsIcon size={18} />
      내 도서관
    </button>
  )
}

export default function App() {
  return (
    <PreferencesProvider>
      <FeedbackProvider>
        <AppShell />
      </FeedbackProvider>
    </PreferencesProvider>
  )
}

function AppShell() {
  const initialRoute = parseRoute(window.location.pathname)
  const [route, setRoute] = useState<Route>(initialRoute)
  const [direction, setDirection] = useState<'forward' | 'back'>('forward')
  const [selectedBook, setSelectedBook] = useState<BookCandidate | null>(
    initialRoute.step === 'detail' ? loadBookFromState(initialRoute.isbn) : null,
  )
  const [resetKey, setResetKey] = useState(0)
  // 마지막으로 그린 경로. 같은 문서 안의 해시 이동(#library 등)도 popstate를 내므로 경로가 같으면 무시한다
  const pathRef = useRef(window.location.pathname)

  // Seed back stack on cold detail entry so the browser back button returns to search
  // (처리방침도 같다 — 주소로 바로 열어도 헤더의 뒤로가 사이트 밖으로 나가지 않게)
  useEffect(() => {
    if (initialRoute.step === 'search') return
    const seeded = (window.history.state as { seeded?: boolean } | null)?.seeded === true
    if (seeded) return

    // 해시도 지킨다 — 공유된 /privacy#officer, 상세의 #library로 들어와도 그 자리가 남게
    const currentUrl = window.location.pathname + window.location.search + window.location.hash
    window.history.replaceState({ seeded: true }, '', '/')
    window.history.pushState({ seeded: true, book: selectedBook }, '', currentUrl)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // popstate: URL 변경 시 React state 재동기화
  useEffect(() => {
    function onPop() {
      if (window.location.pathname === pathRef.current) return
      pathRef.current = window.location.pathname
      const next = parseRoute(window.location.pathname)
      const stateBook = (window.history.state as { book?: unknown } | null)?.book
      const restored =
        next.step === 'detail' && isBookCandidate(stateBook) && stateBook.isbn13 === next.isbn
          ? stateBook
          : null
      setDirection('back')
      setRoute(next)
      setSelectedBook(
        next.step === 'detail' ? (restored ?? loadBookFromState(next.isbn)) : null,
      )
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  // selectedBook → sessionStorage 동기화 (history.state가 비어 있을 때 fallback)
  useEffect(() => {
    try {
      if (selectedBook) {
        sessionStorage.setItem(BOOK_FALLBACK_KEY, JSON.stringify(selectedBook))
      } else {
        sessionStorage.removeItem(BOOK_FALLBACK_KEY)
      }
    } catch {
      // Safari private mode·quota 초과·storage 차단 등 → 무시 (history.state 가 1차 소스)
    }
  }, [selectedBook])

  function goToDetail(book: BookCandidate) {
    window.history.pushState(
      { seeded: true, book },
      '',
      `/book/${encodeURIComponent(book.isbn13)}`,
    )
    pathRef.current = window.location.pathname
    setDirection('forward')
    setSelectedBook(book)
    setRoute({ step: 'detail', isbn: book.isbn13 })
  }

  function goToPrivacy(e: MouseEvent<HTMLAnchorElement>) {
    // 상세에서는 새 탭으로 연다(target). 같은 탭으로 다녀오면 상세가 처음부터 다시 조회한다(도서관·전자도서관 조회가 다시 나감)
    if (route.step === 'detail' || !isPlainLeftClick(e)) return
    e.preventDefault()
    if (window.location.pathname === PRIVACY_PATH) {
      window.scrollTo(0, 0)
      return
    }
    window.history.pushState({ seeded: true }, '', PRIVACY_PATH)
    pathRef.current = PRIVACY_PATH
    setDirection('forward')
    setSelectedBook(null)
    setRoute({ step: 'privacy', isbn: null })
  }

  function handleReset() {
    try {
      sessionStorage.removeItem(SEARCH_CACHE_KEY)
    } catch {
      // 저장소를 막은 브라우저 — 지울 캐시도 없다
    }
    setResetKey(k => k + 1)
    window.history.pushState({ seeded: true }, '', '/')
    pathRef.current = '/'
    setDirection('back')
    setSelectedBook(null)
    setRoute({ step: 'search', isbn: null })
  }

  return (
    <div className="min-h-dvh bg-surface flex flex-col">
      <header
        className="sticky top-0 z-10 bg-white/95 backdrop-blur-sm border-b border-ink-100"
        style={{ paddingTop: 'env(safe-area-inset-top)' }}
      >
        <div className="mx-auto max-w-content px-4 md:px-6 h-14 md:h-16 flex items-center gap-2">
          {route.step !== 'search' && (
            <button
              onClick={() => window.history.back()}
              className="w-11 h-11 -ml-3 rounded-xl flex items-center justify-center text-ink-700 hover:bg-ink-50 transition cursor-pointer"
              aria-label="뒤로"
            >
              <ChevronLeftIcon size={22} strokeWidth={2} />
            </button>
          )}

          <button
            onClick={handleReset}
            className="flex items-center gap-2 min-h-11 cursor-pointer"
            aria-label="홈으로"
          >
            {/* 파비콘과 같은 파일(public/favicon.svg) — 로고 모양을 한 곳에서만 고친다 */}
            <img src="/favicon.svg" alt="" aria-hidden="true" width={32} height={32} className="w-8 h-8" />
            {/* 좁은 폭에서는 글자를 숨기고 로고만 둔다 — 뒤로·의견·내 도서관이 한 줄에 들어가게(320px 기준, 설계 2026-12-04 정할 것 4).
                뒤로 버튼이 있는 화면이 더 좁다. 버튼 접근 이름은 aria-label('홈으로')이라 그대로다 */}
            <span className={`font-bold text-ink-900 text-body-lg tracking-tight ${route.step === 'search' ? 'max-[359px]:hidden' : 'max-[399px]:hidden'}`}>CheckBook</span>
          </button>

          <FeedbackButton source="HEADER" />
          <MyLibraryButton />
        </div>
      </header>

      {/* overflow-x-hidden은 스크롤 컨테이너를 만들어 상세 책 패널의 sticky가 안 먹는다 — clip은 넘침만 자른다.
          clip을 모르는 브라우저(Safari 16 미만)는 hidden으로(그때는 패널이 고정되지 않을 뿐) */}
      <main className="flex-1 overflow-x-hidden supports-[overflow:clip]:overflow-x-clip">
        <div
          key={route.step}
          className={direction === 'forward' ? 'slide-in-right' : 'slide-in-left'}
        >
          {route.step === 'search' && (
            <BookSearchStep
              key={resetKey}
              onSelect={goToDetail}
            />
          )}

          {/* 폭·여백은 상세 화면이 정한다(모바일은 섹션을 화면 끝까지, PC는 책 패널 + 본문 2단) */}
          {route.step === 'detail' && (
            <BookDetailPage
              key={route.isbn}
              isbn13={route.isbn}
              initialBook={selectedBook}
              onReset={handleReset}
            />
          )}

          {route.step === 'privacy' && <PrivacyPage />}
        </div>
      </main>

      <footer className="border-t border-ink-100" style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
        <p className="mx-auto max-w-content px-4 md:px-6 py-5 text-caption text-ink-500">
          © 2026 CheckBook
          {' · '}
          {/* 처리방침 링크는 다른 링크와 구분되게 굵게 둔다(업계 관행) */}
          <a
            href={PRIVACY_PATH}
            onClick={goToPrivacy}
            {...(route.step === 'detail' ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
            className="font-bold text-ink-700 hover:underline underline-offset-2">
            개인정보 처리방침
          </a>
          {' · '}
          <a href={`mailto:${CONTACT_EMAIL}`} className="hover:text-ink-700 hover:underline underline-offset-2">{CONTACT_EMAIL}</a>
        </p>
      </footer>
    </div>
  )
}
