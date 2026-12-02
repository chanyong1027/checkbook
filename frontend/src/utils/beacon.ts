/**
 * 사용 신호(비컨). 브라우저가 `/ev?…`로 짧은 POST를 보내면 Nginx가 앱에 넘기지 않고 204로 답하고 접근 로그에 그 줄만 남긴다
 * (서버 저장소 없음 — 접근 로그 14일, IP를 날짜별 해시로 바꾼 사본으로 보존. 설계 notes/todo/2026-11-29-실사용-관측-빈틈.md "4번").
 * 싣는 것은 아래 세 가지뿐이고 ID·쿠키는 없다. 실패하거나 막혀도(광고 차단기) 화면 동작은 바뀌지 않는다.
 *   t=visit  탭당 한 번. r=처음 온 날로부터 며칠 만인지, lib=내 도서관 설정이 있는지
 *   t=out    바깥 링크를 누를 때. k=링크 종류(data-out), from=sum이면 한눈 요약 칸
 *   t=err    화면 JS 오류. m=메시지 앞 100자, at=파일:줄:칸
 */
import { LEGACY_ELIB_KEY, PREFERENCES_KEY, normalizePreferences, type KeyValueStore } from '../preferences/preferences.ts'

export const BEACON_PATH = '/ev'

/** 링크 종류. 이 밖의 값은 보내지 않는다(로그에 아무 글자나 남지 않게) */
export const OUT_KINDS = [
  'lib_site', 'lib_home', 'map', 'route', 'elib', 'millie', 'sub', 'yes24', 'aladin', 'offstore',
] as const
export type OutKind = (typeof OUT_KINDS)[number]

const FIRST_DAY_KEY = 'cb_first_day'
const VISIT_SENT_KEY = 'cb_visit_sent'
const MAX_MESSAGE = 100
const MAX_ERRORS_PER_PAGE = 5

export type VisitBucket = 'new' | '0d' | '1d' | '7d' | '30d' | 'old' | 'na'

/** 로컬 날짜 YYYY-MM-DD */
export function localDay(date: Date): string {
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${m}-${d}`
}

/** 처음 온 날과 오늘 사이를 구간으로. 처음 온 날을 모르면 new, 형식이 깨졌으면 na */
export function visitBucket(firstDay: string | null, today: string): VisitBucket {
  if (firstDay === null) return 'new'
  const a = Date.parse(`${firstDay}T00:00:00Z`)
  const b = Date.parse(`${today}T00:00:00Z`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(firstDay) || Number.isNaN(a) || Number.isNaN(b)) return 'na'
  const days = Math.round((b - a) / 86_400_000)
  if (days <= 0) return '0d'
  if (days === 1) return '1d'
  if (days <= 7) return '7d'
  if (days <= 30) return '30d'
  return 'old'
}

export function isOutKind(value: string | undefined): value is OutKind {
  return value !== undefined && (OUT_KINDS as readonly string[]).includes(value)
}

/** 페이지 하나에서 보낼 오류를 고른다. 같은 메시지는 한 번, 최대 5개 */
export class ErrorFilter {
  private readonly seen = new Set<string>()
  private readonly origin: string

  // 매개변수 속성(private readonly origin)은 node --test의 타입 제거 모드가 못 읽어 풀어 쓴다
  constructor(origin: string) {
    this.origin = origin
  }

  /** 보낼 값. 보내지 않을 오류면 null */
  params(message: string, filename?: string, line?: number, col?: number): Record<string, string> | null {
    // 다른 도메인 스크립트(확장 프로그램 등)는 내용이 가려져 'Script error.'로 오고, 우리 코드가 아니다
    if (!message || message === 'Script error.' || message.startsWith('ResizeObserver loop')) return null
    if (filename && !filename.startsWith(`${this.origin}/`)) return null
    const m = message.slice(0, MAX_MESSAGE)
    if (this.seen.has(m) || this.seen.size >= MAX_ERRORS_PER_PAGE) return null
    this.seen.add(m)
    const out: Record<string, string> = { t: 'err', m }
    if (filename) {
      const base = filename.split(/[?#]/)[0].split('/').pop() ?? ''
      out.at = `${base}:${line ?? 0}:${col ?? 0}`
    }
    return out
  }
}

/** unhandledrejection의 reason을 메시지 한 줄로 */
export function rejectionMessage(reason: unknown): string {
  if (reason instanceof Error) return `${reason.name}: ${reason.message}`
  if (typeof reason === 'string') return reason
  return 'unhandledrejection'
}

export function beaconUrl(params: Record<string, string>): string {
  return `${BEACON_PATH}?${new URLSearchParams(params)}`
}

function send(params: Record<string, string>): void {
  try {
    const url = beaconUrl(params)
    if (typeof navigator.sendBeacon === 'function' && navigator.sendBeacon(url)) return
    void fetch(url, { method: 'POST', keepalive: true }).catch(() => {})
  } catch {
    // 보내지 못해도 화면에는 영향이 없다
  }
}

function safeStore(get: () => Storage): KeyValueStore | null {
  try {
    const s = get()
    s.getItem(FIRST_DAY_KEY)
    return s
  } catch {
    return null // 저장소를 막은 브라우저(일부 사생활 보호 모드)
  }
}

/**
 * 내 도서관 설정이 있는지. 설정 코드(loadPreferences)와 같은 순서로 판단하되(새 키가 있으면 새 키만, 없을 때만 옛 키),
 * 그 코드는 옛 값 옮기기로 저장소를 고치므로 읽기만 한다. 옛 전자도서관이 5곳을 넘어 아직 고르는 중인 사람도 설정이 있는
 * 사람으로 본다(lib은 "설정해 둔 기존 사용자" 표시라서)
 */
export function hasSavedLibraries(local: KeyValueStore): boolean {
  const raw = local.getItem(PREFERENCES_KEY)
  if (raw != null) {
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch { return false }
    const p = normalizePreferences(parsed)
    return !!p && (p.publicLibraries.length > 0 || p.eLibraryIds.length > 0 || p.referenceLibrary !== null)
  }
  const legacyRaw = local.getItem(LEGACY_ELIB_KEY)
  if (legacyRaw == null) return false
  let legacy: unknown
  try { legacy = JSON.parse(legacyRaw) } catch { return false }
  return Array.isArray(legacy) && legacy.some(id => Number.isInteger(id) && id > 0)
}

/**
 * 이번 탭의 방문 신호. 이 탭에서 이미 보냈으면 null. 저장소가 없거나(null) 던져도 신호는 만든다(r=na) —
 * 그때는 탭당 한 번을 지키지 못하고 새로고침마다 보낸다
 */
export function visitParams(local: KeyValueStore | null, session: KeyValueStore | null, today: string): Record<string, string> | null {
  try {
    if (session?.getItem(VISIT_SENT_KEY)) return null
    session?.setItem(VISIT_SENT_KEY, '1')
  } catch { /* 탭당 한 번을 못 지켜도 보낸다 */ }

  let r: VisitBucket = 'na'
  let lib = '0'
  if (local) {
    try {
      const first = local.getItem(FIRST_DAY_KEY)
      r = visitBucket(first, today)
      if (first === null) local.setItem(FIRST_DAY_KEY, today)
    } catch { r = 'na' }
    try {
      lib = hasSavedLibraries(local) ? '1' : '0'
    } catch { /* 설정을 못 읽으면 0 */ }
  }
  return { t: 'visit', r, lib }
}

/** data-out이 달린 요소의 신호. 도서관 POST 폼은 submit에서만 센다(폼 안 버튼 클릭까지 세면 두 번) */
export function outParamsOf(
  el: { tagName: string; dataset: { out?: string; outFrom?: string } } | null,
  fromSubmit: boolean,
): Record<string, string> | null {
  if (!el) return null
  if ((el.tagName === 'FORM') !== fromSubmit) return null
  const k = el.dataset.out
  if (!isOutKind(k)) return null
  return el.dataset.outFrom === 'sum' ? { t: 'out', k, from: 'sum' } : { t: 'out', k }
}

function outParams(target: EventTarget | null, fromSubmit: boolean): Record<string, string> | null {
  if (!(target instanceof Element)) return null
  return outParamsOf(target.closest<HTMLElement>('[data-out]'), fromSubmit)
}

let started = false

/** 앱 시작 때 한 번 부른다 */
export function startBeacon(): void {
  if (started || typeof window === 'undefined') return
  started = true
  const visit = visitParams(safeStore(() => window.localStorage), safeStore(() => window.sessionStorage), localDay(new Date()))
  if (visit) send(visit)

  const onClick = (e: MouseEvent) => {
    // 왼쪽(키보드 Enter 포함)과 가운데 버튼만. 오른쪽 버튼 메뉴의 '새 탭에서 열기'는 잡지 못한다
    // (가운데 버튼에 click도 보내는 브라우저가 있어 click은 왼쪽만 센다 — 두 번 세지 않게)
    if (e.type === 'auxclick' ? e.button !== 1 : e.button !== 0) return
    const p = outParams(e.target, false)
    if (p) send(p)
  }
  document.addEventListener('click', onClick, true)
  document.addEventListener('auxclick', onClick, true)
  document.addEventListener('submit', e => {
    const p = outParams(e.target, true)
    if (p) send(p)
  }, true)

  const errors = new ErrorFilter(window.location.origin)
  window.addEventListener('error', e => {
    const p = errors.params(e.message, e.filename, e.lineno, e.colno)
    if (p) send(p)
  })
  window.addEventListener('unhandledrejection', e => {
    const p = errors.params(rejectionMessage(e.reason))
    if (p) send(p)
  })
}
