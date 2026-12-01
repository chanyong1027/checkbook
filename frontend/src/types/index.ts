// /api/books/search
export interface BookCandidate {
  title: string
  author: string
  publisher: string
  isbn13: string
  coverUrl: string
  publishedAt: string
}

export interface Pagination {
  page: number
  size: number
  totalCount: number
  isEnd: boolean
}

export interface BookCandidateResponse {
  items: BookCandidate[]
  pagination: Pagination
}

// /api/featured
export type FeaturedSectionType = 'BESTSELLER' | 'NEW' | 'LOAN'
export type FeaturedSource = 'DATANARU' | 'YES24'

export interface FeaturedBooksResponse {
  type: FeaturedSectionType
  source: FeaturedSource
  items: BookCandidate[]
  lastFetchedAt: string | null
  stale: boolean
}

// /api/search
export interface BookInfo {
  title: string | null
  author: string | null
  isbn13: string | null
  publisher: string | null
  coverUrl: string | null
}

export interface PublicLibraryInfo {
  libraryName: string
  hasBook: boolean
  loanAvailable: boolean
  address: string
  latitude: number
  longitude: number
  distance: number
  homepage: string
}

export interface UsedBookInfo {
  productUrl: string | null
}

export interface OffStoreInfo {
  storeName: string
  address: string | null
  distance: number | null
  link: string
  latitude: number | null
  longitude: number | null
}

export interface OffStoreResponse {
  stores: OffStoreInfo[]
}

export interface NewBookInfo {
  price: number
  productUrl: string
}

export interface MillieAvailability {
  available: boolean
  bookSeq: string | null
  detailUrl: string | null
  format: 'EBOOK' | 'AUDIOBOOK' | 'EBOOK_AND_AUDIOBOOK' | null
}

/** 있음/없음을 확인하지 않은 다른 구독 서비스의 검색 링크 */
export interface SubscriptionSearchLink {
  name: string
  url: string
}

export interface SubscriptionInfo {
  millie: MillieAvailability
  // 이 필드가 없는 옛 서버 응답에서도 화면이 깨지지 않게 선택으로 둔다(프런트·서버 배포 순서 차이)
  searchLinks?: SubscriptionSearchLink[]
}

export type SearchSection = 'PUBLIC_LIBRARY' | 'USED_BOOK' | 'NEW_BOOK' | 'SUBSCRIPTION'

export type SearchSectionStatus = 'SUCCESS' | 'FAILED' | 'SKIPPED'

/**
 * 섹션 상태의 사유(기계용 코드). 안내 문구는 이 코드로 고른다.
 * 모르는 코드가 오면 status로 처리한다(서버가 코드를 늘려도 화면이 깨지지 않게).
 */
export type SearchSectionReason =
  | 'NON_STANDARD_ISBN'
  | 'NO_LOCATION'
  | 'NO_METADATA'
  | 'NOT_FOUND'
  | 'PRICE_UNAVAILABLE'
  | 'TIMEOUT'
  | 'RATE_LIMITED'
  | 'DAILY_LIMIT'
  | 'UNAVAILABLE'

export interface SectionStatusDetail {
  section: SearchSection
  status: SearchSectionStatus
  // (string & {}): 서버가 새 코드를 보내도 받되, 알려진 코드의 자동완성·오타 검사는 유지
  reason?: SearchSectionReason | (string & {}) | null
}

/** 책 정보의 출처(YES24 / 프런트가 보낸 후보 정보 / 없음)와 YES24 조회 결과 */
export interface IdentificationInfo {
  source: 'YES24' | 'HINT' | 'NONE'
  yes24: 'FOUND' | 'NOT_FOUND' | 'TIMEOUT' | 'RATE_LIMITED' | 'DAILY_LIMIT' | 'FAILED' | 'SKIPPED'
}

export interface FailureDetail {
  section: SearchSection
  reason: string
}

export interface SearchMetadata {
  searchedAt: string
  sectionStatuses: SectionStatusDetail[]
  failures: FailureDetail[]
  /** 근처 도서관 후보 총 수 (위치 미제공 등으로 섹션 스킵 시 null) */
  publicLibraryTotal: number | null
  /** 더 조회할 근처 도서관 후보가 남아있는지 (소장 여부와 무관) */
  publicLibraryHasMore: boolean
  publicLibraryNextOffset: number | null
  identification?: IdentificationInfo
}

export interface SearchResponse {
  book: BookInfo
  publicLibraries: PublicLibraryInfo[]
  usedBook: UsedBookInfo | null
  newBook: NewBookInfo | null
  subscription: SubscriptionInfo
  metadata: SearchMetadata
}

// /api/elibraries
export interface ELibraryInfo {
  libraryId: number
  name: string
  vendorType: string
  region: string
}

// /api/elibraries/search
export interface ELibraryBook {
  title: string
  author: string
  publisher: string
  coverUrl: string
  available: boolean
  detailUrl: string
}

export type ELibrarySearchStatus = 'SUCCESS' | 'FAILED' | 'TIMEOUT' | 'DAILY_LIMIT'

export interface ELibraryResult {
  libraryId: number
  libraryName: string
  vendorType: string
  books: ELibraryBook[]
  status: ELibrarySearchStatus
  elapsedMs: number
}

export interface ELibraryFailureDetail {
  libraryId: number
  libraryName: string | null
  reason: string
}

export interface ELibrarySearchMetadata {
  totalElapsedMs: number
  searchedAt: string
  failures: ELibraryFailureDetail[]
}

export interface ELibrarySearchResponse {
  results: ELibraryResult[]
  metadata: ELibrarySearchMetadata
}

// --- 공공도서관 기관 검색(자체 DB, D7-1) ---

export interface PublicLibraryDirectoryItem {
  libCode: string
  name: string
  address: string | null
  latitude: number
  longitude: number
}

export interface PublicLibraryDirectoryResponse {
  items: PublicLibraryDirectoryItem[]
  hasNext: boolean
}

// --- 공공도서관 배치 조회(D7-1) ---

export type LibraryState = 'AVAILABLE' | 'ON_LOAN' | 'NOT_HELD' | 'UNKNOWN'

/** 서버가 값을 늘려도 화면이 깨지지 않게 string도 받는다(모르는 이유는 '확인 못 함'으로) */
export type LibraryCheckFailure =
  | 'TIMEOUT' | 'UPSTREAM_ERROR' | 'POOL_BUSY' | 'CIRCUIT_OPEN' | 'DAILY_LIMIT' | 'INVALID_RESPONSE' | (string & {})

export type BatchStopReason =
  | 'NONE' | 'DAILY_LIMIT' | 'CIRCUIT_OPEN' | 'POOL_BUSY' | 'BATCH_DEADLINE' | (string & {})

export interface PublicLibraryBatchItem {
  libCode: string
  name: string
  address: string | null
  latitude: number
  longitude: number
  /** 기준점에서 직선거리(km). 내 도서관(SAVED) 조회는 null */
  distanceKm: number | null
  homepage: string | null
  state: LibraryState
  reason: LibraryCheckFailure | null
  /** 그 도서관 사이트에서 이 책을 검색하는 링크. 형식이 없거나 제목을 보내지 않았으면 null(홈페이지 링크를 쓴다) */
  searchLink: PublicLibrarySearchLink | null
}

/** 사용자 브라우저가 여는 도서관 사이트 검색 링크. POST면 fields를 새 탭에서 제출한다(주소에 검색어가 안 남는 사이트) */
export interface PublicLibrarySearchLink {
  kind: 'RESULT' | 'SEARCH_PAGE'
  method: 'GET' | 'POST'
  url: string
  fields: Record<string, string> | null
}

export interface PublicLibraryBatchResponse {
  items: PublicLibraryBatchItem[]
  /** 이번에 고른 후보 구간의 끝. null은 후보(주변 탐색 반경 안) 소진 */
  nextOffset: number | null
  stopReason: BatchStopReason
}
