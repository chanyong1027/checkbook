/**
 * 사용 신호(비컨). 브라우저가 `/ev?…`로 짧은 POST를 보내면 Nginx가 앱에 넘기지 않고 204로 답하고 접근 로그에 그 줄만 남긴다
 * (앱 저장소 없음 — 접근 로그 14일, IP·ID를 날짜별 해시로 바꾼 사본, 하루 보고서의 활성 ID 파일 35일. 설계 notes/todo/2026-11-29-실사용-관측-빈틈.md "4번").
 * 싣는 것은 아래 다섯 가지뿐이다. 실패하거나 막혀도(광고 차단기) 화면 동작은 바뀌지 않는다.
 *   t=visit  탭당 한 번. lib=내 도서관 설정이 있는지
 *   t=act    검색 첫 쪽 실행, 상세 열기. k=search|detail(검색어·ISBN은 싣지 않는다)
 *   t=out    바깥 링크를 누를 때. k=링크 종류(data-out), from=sum이면 한눈 요약 칸
 *   t=lib    주변 도서관 탐색 한 번이 끝나거나 탐색 중 떠날 때. 걸린 시간과 개수만(libParams)
 *   t=err    화면 JS 오류. m=메시지 앞 100자, at=파일:줄:칸
 * lib과 err을 뺀 셋에는 브라우저 ID(id=, visitorId.ts)를 싣는다. 통계를 끄거나(처리방침 스위치) 브라우저가 GPC를 보내면 아무것도 보내지 않는다.
 * 검색·상세 API 요청에는 ID를 싣지 않는다(ID와 검색어·본 책을 잇지 않는다 — 설계 notes/plans/2026-12-08-방문자-익명ID-설계.md).
 */
import { LEGACY_ELIB_KEY, PREFERENCES_KEY, normalizePreferences, type KeyValueStore } from '../preferences/preferences.ts'
import type { RoundTiming } from '../components/library/exploreTiming.ts'
import { forgetVisitorId, newUuid, visitorId } from './visitorId.ts'

export const BEACON_PATH = '/ev'

/** 링크 종류. 이 밖의 값은 보내지 않는다(로그에 아무 글자나 남지 않게) */
export const OUT_KINDS = [
  'lib_site', 'lib_home', 'map', 'route', 'elib', 'millie', 'sub', 'yes24', 'aladin', 'offstore',
] as const
export type OutKind = (typeof OUT_KINDS)[number]

/** 되돌리기: false로 두면 ID를 싣지 않고 저장된 ID를 지운다(다른 신호는 그대로 보낸다) */
export const SEND_VISITOR_ID = true

/** 통계 끔 표시('1'). 처리방침의 "사용 통계 보내지 않기" 스위치가 쓴다 */
export const NO_STATS_KEY = 'cb_no_stats'
/** 예전 화면이 r=를 만들려고 남긴 첫 방문일. 이제 쓰지 않아 지운다 */
const FIRST_DAY_KEY = 'cb_first_day'
const VISIT_SENT_KEY = 'cb_visit_sent'
const MAX_MESSAGE = 100
const MAX_ERRORS_PER_PAGE = 5

export type ActKind = 'search' | 'detail'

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

/** 통계를 껐는지. 저장소가 막혔으면 끌 수도 없었으니 false */
export function statsOff(local: KeyValueStore | null): boolean {
  try {
    return local?.getItem(NO_STATS_KEY) === '1'
  } catch {
    return false
  }
}

/** 스위치. 켜면 저장된 ID도 지운다. 저장하지 못했으면 false */
export function setStatsOff(local: KeyValueStore | null, off: boolean): boolean {
  if (!local) return false
  try {
    if (off) local.setItem(NO_STATS_KEY, '1')
    else local.removeItem(NO_STATS_KEY)
  } catch {
    return false
  }
  if (off) forgetVisitorId(local)
  return true
}

export interface SendOptions {
  /** 브라우저의 Global Privacy Control 신호 */
  gpc: boolean
  /** SEND_VISITOR_ID */
  sendId: boolean
  newId: () => string
}

/**
 * 실제로 보낼 값. 보내지 않을 때 null. 보낼 때마다 저장소를 다시 읽어 다른 탭에서 통계를 꺼도 다음 전송부터 멈춘다.
 * 통계 끔·GPC면 lib·err까지 아무것도 보내지 않는다
 */
export function outgoing(params: Record<string, string>, local: KeyValueStore | null, opts: SendOptions): Record<string, string> | null {
  if (opts.gpc || statsOff(local)) {
    forgetVisitorId(local)
    return null
  }
  if (!opts.sendId) {
    forgetVisitorId(local)
    return params
  }
  // 오류 메시지는 사람과 잇지 않고, 도서관 탐색은 사람이 아니라 탐색 단위로 세면 된다
  if (params.t === 'err' || params.t === 'lib') return params
  const id = visitorId(local, opts.newId)
  // ID를 만드는 사이 다른 탭에서 끈 것이 이미 보이면 방금 만든 ID를 남기지 않는다(다른 탭의 저장은 늦게 보여 틈을 줄일 뿐이다.
  // 남은 ID는 다음 전송의 첫 검사에서 지워진다)
  if (statsOff(local)) {
    forgetVisitorId(local)
    return null
  }
  return id ? { ...params, id } : params
}

/**
 * 앱 시작 때: ID를 보내지 않을 브라우저(GPC·통계 끔·되돌리기)면 남은 ID를 지운다. 이 탭에서 visit을 이미 보냈으면
 * 새로고침해도 visit이 나가지 않아, 다음 전송이 없으면 outgoing의 삭제가 돌지 않는다
 */
export function forgetIdIfNotSending(local: KeyValueStore | null, opts: Pick<SendOptions, 'gpc' | 'sendId'>): void {
  if (opts.gpc || !opts.sendId || statsOff(local)) forgetVisitorId(local)
}

export function actParams(k: ActKind): Record<string, string> {
  return { t: 'act', k }
}

/** 정수로 맞추고 범위 밖은 자른다(로그에 정한 모양만 남게) */
function whole(value: number, max: number): string {
  return String(Math.min(max, Math.max(0, Math.round(value))))
}

const MAX_MS = 99_999

/**
 * 탐색 한 번의 시간과 개수. ISBN·좌표·도서관 코드는 싣지 않는다. 읽는 쪽은 deploy/report/first_week_report.py LibrarySummary
 *   w 1=첫 탐색 2=더 찾기, s 끝난 이유, f 첫 결과까지 ms, fb 첫 결과가 나온 배치, mb 그때까지 가장 느린 배치 ms,
 *   e 끝까지 ms, bc 보낸 배치, c 확인한 곳, h 찾은 소장 도서관, u 확인 못 한 곳. 없는 값은 '-'
 */
export function libParams(r: RoundTiming): Record<string, string> {
  return {
    t: 'lib',
    w: r.first ? '1' : '2',
    s: r.end,
    f: r.firstResultMs == null ? '-' : whole(r.firstResultMs, MAX_MS),
    fb: r.firstResultBatch == null ? '-' : whole(r.firstResultBatch, 4),
    mb: whole(r.slowestBatchMs, MAX_MS),
    e: whole(r.elapsedMs, MAX_MS),
    bc: whole(r.batches, 4),
    c: whole(r.checked, 20),
    h: whole(r.found, 5),
    u: whole(r.unknown, 20),
  }
}

/** 브라우저의 Global Privacy Control 신호. 처리방침이 안내에 쓴다 */
export function gpcOn(): boolean {
  try {
    return (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true
  } catch {
    return false
  }
}

function send(params: Record<string, string>): void {
  try {
    const p = outgoing(params, localStore(), { gpc: gpcOn(), sendId: SEND_VISITOR_ID, newId: () => newUuid(crypto) })
    if (!p) return
    const url = beaconUrl(p)
    if (typeof navigator.sendBeacon === 'function' && navigator.sendBeacon(url)) return
    void fetch(url, { method: 'POST', keepalive: true }).catch(() => {})
  } catch {
    // 보내지 못해도 화면에는 영향이 없다
  }
}

function safeStore(get: () => Storage): KeyValueStore | null {
  try {
    const s = get()
    s.getItem(NO_STATS_KEY)
    return s
  } catch {
    return null // 저장소를 막은 브라우저(일부 사생활 보호 모드)
  }
}

function localStore(): KeyValueStore | null {
  return typeof window === 'undefined' ? null : safeStore(() => window.localStorage)
}

/** 처리방침 스위치가 읽는다 */
export function loadStatsOff(): boolean {
  return statsOff(localStore())
}

/** 처리방침 스위치가 쓴다. 저장하지 못했으면 false */
export function saveStatsOff(off: boolean): boolean {
  return setStatsOff(localStore(), off)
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
 * 이번 탭의 방문 신호. 이 탭에서 이미 보냈으면 null. 저장소가 없거나(null) 던져도 신호는 만든다 —
 * 그때는 탭당 한 번을 지키지 못하고 새로고침마다 보낸다
 */
export function visitParams(local: KeyValueStore | null, session: KeyValueStore | null): Record<string, string> | null {
  try {
    if (session?.getItem(VISIT_SENT_KEY)) return null
    session?.setItem(VISIT_SENT_KEY, '1')
  } catch { /* 탭당 한 번을 못 지켜도 보낸다 */ }

  let lib = '0'
  if (local) {
    try {
      lib = hasSavedLibraries(local) ? '1' : '0'
    } catch { /* 설정을 못 읽으면 0 */ }
  }
  return { t: 'visit', lib }
}

export function dropFirstDay(local: KeyValueStore | null): void {
  try {
    local?.removeItem(FIRST_DAY_KEY)
  } catch { /* 막힌 저장소에는 지울 것도 없다 */ }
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
  const local = localStore()
  dropFirstDay(local)
  forgetIdIfNotSending(local, { gpc: gpcOn(), sendId: SEND_VISITOR_ID })
  const visit = visitParams(local, safeStore(() => window.sessionStorage))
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

/** 검색 첫 쪽 실행·상세 열기. 종류만 보낸다 */
export function sendActivity(k: ActKind): void {
  if (typeof window === 'undefined') return
  send(actParams(k))
}

/** 주변 도서관 탐색 한 번. null(이미 보낸 탐색)이면 보내지 않는다 */
export function sendLibRound(round: RoundTiming | null): void {
  if (!round || typeof window === 'undefined') return
  send(libParams(round))
}
