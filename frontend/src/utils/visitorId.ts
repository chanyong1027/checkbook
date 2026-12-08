/**
 * 브라우저 ID(처리방침의 "방문자 번호"). 브라우저마다 무작위 UUID를 한 번 만들어 localStorage에 두고 비컨에 싣는다.
 * 하루 보고서가 이 값으로 방문·DAU·MAU를 센다(설계 notes/plans/2026-12-08-방문자-익명ID-설계.md).
 * 기기 정보·시각·IP에서 만든 값은 쓰지 않는다. 값은 콘솔·화면 어디에도 찍지 않는다.
 */
import type { KeyValueStore } from '../preferences/preferences.ts'

export const VISITOR_ID_KEY = 'cb_vid'

// 서버 보고서(deploy/report/first_week_report.py VISITOR_ID_RE)와 같은 모양. 다르면 보고서가 세지 않는다
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function isUuid(value: string | null): value is string {
  return value !== null && UUID_RE.test(value)
}

/** crypto의 필요한 부분. 시험에서 가짜로 바꾼다 */
export type RandomSource = Pick<Crypto, 'getRandomValues'> & { randomUUID?: () => string }

/** randomUUID는 보안 연결(https)에서만 있어 없으면 getRandomValues로 v4를 만든다 */
export function newUuid(source: RandomSource): string {
  if (typeof source.randomUUID === 'function') return source.randomUUID()
  const b = source.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 0x0f) | 0x40 // 버전 4
  b[8] = (b[8] & 0x3f) | 0x80 // 변형 10xx
  const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/**
 * 이 브라우저의 ID. 보낼 때마다 저장소에서 다시 읽는다(탭 메모리에 들지 않음). 없으면 만들어 저장한 뒤 다시 읽는다.
 * 새 브라우저의 두 탭이 동시에 만들면 첫 전송은 서로 다른 값일 수 있지만(다른 탭의 저장은 늦게 보인다) 다음 전송부터는
 * 나중에 저장된 하나로 모인다. 저장소가 없거나 저장이 안 되면 null(ID 없이 보낸다 —
 * 저장 안 된 값을 보내면 보낼 때마다 다른 사람이 된다)
 */
export function visitorId(store: KeyValueStore | null, create: () => string): string | null {
  if (!store) return null
  try {
    const saved = store.getItem(VISITOR_ID_KEY)
    if (isUuid(saved)) return saved
    store.setItem(VISITOR_ID_KEY, create())
    const stored = store.getItem(VISITOR_ID_KEY)
    return isUuid(stored) ? stored : null
  } catch {
    return null
  }
}

/** 저장된 ID를 지운다(통계 끔·되돌리기) */
export function forgetVisitorId(store: KeyValueStore | null): void {
  try {
    store?.removeItem(VISITOR_ID_KEY)
  } catch { /* 막힌 저장소에는 지울 것도 없다 */ }
}
