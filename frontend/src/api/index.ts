import type {
  BookCandidateResponse,
  SearchResponse,
  ELibraryInfo,
  ELibrarySearchResponse,
  OffStoreResponse,
  FeaturedBooksResponse,
  FeaturedSectionType,
  PublicLibraryDirectoryResponse,
  PublicLibraryBatchResponse,
} from '../types'
import { toApiError } from './errors.ts'

// import.meta.env는 Vite가 채운다. Vite 없이 도는 단위 테스트(node --test)에서는 없으므로 같은 출처('')로 둔다
const API_BASE_URL = import.meta.env?.VITE_API_BASE_URL?.replace(/\/$/, '') ?? ''

/**
 * 서버로 보내는 좌표는 소수 셋째 자리(약 100m)로 줄인다. 주변 도서관 탐색·가까운 매장에는 충분하고,
 * 혹시 중간 경로(로그·CDN)에 남아도 집 주소 수준의 정밀 위치가 되지 않게 한다. 화면(지도의 내 위치)은 원래 값을 쓴다
 */
export function coarseCoordinate(value: number): number {
  return Math.round(value * 1000) / 1000
}

function apiUrl(path: string): string {
  return `${API_BASE_URL}${path.startsWith('/') ? path : `/${path}`}`
}

async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(apiUrl(path), signal ? { signal } : undefined)
  if (!res.ok) {
    throw await toApiError(res)
  }
  return res.json() as Promise<T>
}

/**
 * 본문 없는 성공(201·204)만 받는 JSON POST. 이 서비스의 첫 POST(의견 보내기)다.
 * referrerPolicy를 'no-referrer'로 두지 않는다 — 그러면 같은 출처라도 Origin: null로 가 서버 CORS가 403을 준다
 */
async function postJson(path: string, body: unknown, timeoutMs: number): Promise<void> {
  // 응답도 거절도 없는 네트워크(휴대폰 연결 끊김 등)에서 '보내는 중'에 멈추지 않게 제한 시간을 둔다.
  // 오류 본문을 읽는 동안도 같은 신호로 끊긴다. 끊기면 실패로 보고 글을 남긴다(이미 저장됐을 수는 있다)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new DOMException('의견 보내기 제한 시간 초과', 'TimeoutError')), timeoutMs)
  try {
    const res = await fetch(apiUrl(path), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    // 201·204만 성공이다. 공용 와이파이 인증 페이지처럼 가로챈 200 HTML을 '보냈어요'로 보이면 안 된다
    if (res.status !== 201 && res.status !== 204) {
      throw await toApiError(res)
    }
  } finally {
    clearTimeout(timer)
  }
}

/** 의견 보내기 제한 시간. 서버는 보통 수십 ms, Nginx는 60초에 504를 준다 — 사람이 기다릴 만한 길이로 */
const FEEDBACK_TIMEOUT_MS = 20_000

/** 의견을 누른 버튼. 서버는 이것만 저장한다(어느 책을 보던 중인지는 저장하지 않음) */
export type FeedbackSource = 'HEADER' | 'DETAIL'

/** 의견 보내기. 성공은 201 본문 없음, 실패는 서버 code를 가진 ApiError(FEEDBACK_REJECTED·FEEDBACK_DAILY_LIMIT_EXCEEDED·FEEDBACK_CLOSED_TODAY) */
export function sendFeedback(content: string, source: FeedbackSource, timeoutMs = FEEDBACK_TIMEOUT_MS): Promise<void> {
  return postJson('/api/feedback', { content, source }, timeoutMs)
}

export function searchBooks(
  q: string,
  page = 1,
  size = 10,
  signal?: AbortSignal,
): Promise<BookCandidateResponse> {
  return get(
    `/api/books/search?q=${encodeURIComponent(q)}&page=${page}&size=${size}`,
    signal,
  )
}

/** 상세 화면이 이미 가진 후보 정보. YES24가 실패하거나 못 찾을 때 서버가 표시·밀리 매칭에 쓴다 */
export interface SearchHint {
  title?: string
  author?: string
  publisher?: string
  cover?: string
}

export function searchMain(
  q: string,
  lat?: number,
  lon?: number,
  signal?: AbortSignal,
  hint?: SearchHint | null,
): Promise<SearchResponse> {
  const params = new URLSearchParams({ q })
  if (lat != null) params.set('lat', String(lat))
  if (lon != null) params.set('lon', String(lon))
  if (hint) {
    // 빈 값은 보내지 않는다(서버는 모두 비면 힌트 없음으로 본다)
    if (hint.title) params.set('title', hint.title)
    if (hint.author) params.set('author', hint.author)
    if (hint.publisher) params.set('publisher', hint.publisher)
    if (hint.cover) params.set('cover', hint.cover)
  }
  return get(`/api/search?${params}`, signal)
}

export function getELibraries(params?: {
  region?: string
  vendorType?: string
  keyword?: string
}): Promise<ELibraryInfo[]> {
  const p = new URLSearchParams()
  if (params?.region) p.set('region', params.region)
  if (params?.vendorType) p.set('vendorType', params.vendorType)
  if (params?.keyword) p.set('keyword', params.keyword)
  const qs = p.toString()
  return get(`/api/elibraries${qs ? `?${qs}` : ''}`)
}

export function searchELibraries(
  title: string,
  author: string | null | undefined,
  libraryIds: string,
  signal?: AbortSignal,
): Promise<ELibrarySearchResponse> {
  const p = new URLSearchParams({ title, libraryIds })
  if (author) p.set('author', author)
  return get(`/api/elibraries/search?${p}`, signal)
}

export function getOffStores(
  isbn13: string,
  lat: number,
  lon: number,
  signal?: AbortSignal,
): Promise<OffStoreResponse> {
  const params = new URLSearchParams({
    isbn13,
    lat: String(coarseCoordinate(lat)),
    lon: String(coarseCoordinate(lon)),
  })
  return get(`/api/off-stores?${params}`, signal)
}

/** 기관 이름·주소 검색(자체 DB만 읽음 — 정보나루를 부르지 않는다). 내 도서관·기준 도서관 고르기용 */
export function searchPublicLibraries(
  keyword: string,
  page = 0,
  size = 20,
  signal?: AbortSignal,
): Promise<PublicLibraryDirectoryResponse> {
  const params = new URLSearchParams({ keyword, page: String(page), size: String(size) })
  return get(`/api/public-libraries?${params}`, signal)
}

/** 주변 도서관 5곳 배치. 기준은 좌표 또는 기준 도서관 중 하나. 한 탐색 동안 같은 기준을 보내야 offset이 이어진다 */
export function getNearbyLibraryBatch(
  isbn13: string,
  origin: { lat: number; lon: number } | { referenceLibCode: string },
  offset: number,
  signal?: AbortSignal,
  title?: string | null,
): Promise<PublicLibraryBatchResponse> {
  const params = new URLSearchParams({ isbn13, mode: 'NEARBY', offset: String(offset) })
  // 제목을 보내면 서버가 도서관 사이트 검색 링크(searchLink)를 함께 준다
  if (title) params.set('title', title.slice(0, 200))
  if ('referenceLibCode' in origin) {
    params.set('referenceLibCode', origin.referenceLibCode)
  } else {
    params.set('lat', String(coarseCoordinate(origin.lat)))
    params.set('lon', String(coarseCoordinate(origin.lon)))
  }
  return get(`/api/public-libraries/availability/batch?${params}`, signal)
}

/** 내 도서관(최대 5곳) 또는 확인 못 한 곳 다시 확인. 거리·nextOffset 없음 */
export function getSavedLibraryBatch(
  isbn13: string,
  libCodes: string[],
  signal?: AbortSignal,
  title?: string | null,
): Promise<PublicLibraryBatchResponse> {
  const params = new URLSearchParams({ isbn13, mode: 'SAVED', libraryCodes: libCodes.join(',') })
  if (title) params.set('title', title.slice(0, 200))
  return get(`/api/public-libraries/availability/batch?${params}`, signal)
}

export function getFeatured(
  type: FeaturedSectionType,
  signal?: AbortSignal,
): Promise<FeaturedBooksResponse> {
  return get(`/api/featured?type=${encodeURIComponent(type)}`, signal)
}
