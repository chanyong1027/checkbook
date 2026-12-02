/** 주소 경로 → 화면. 검색(홈)·책 상세·개인정보 처리방침 셋뿐이고, 모르는 경로는 검색으로 보낸다 */
export type Route =
  | { step: 'search'; isbn: null }
  | { step: 'detail'; isbn: string }
  | { step: 'privacy'; isbn: null }

export const PRIVACY_PATH = '/privacy'

export function parseRoute(pathname: string): Route {
  const m = pathname.match(/^\/book\/(\d{13})$/)
  if (m) return { step: 'detail', isbn: m[1] }
  if (pathname === PRIVACY_PATH) return { step: 'privacy', isbn: null }
  return { step: 'search', isbn: null }
}

/**
 * 링크를 화면 안 이동으로 가로채도 되는 클릭인가. 새 탭·새 창(Ctrl·Cmd·Shift·Alt, 가운데 버튼)은
 * 브라우저 기본 동작에 맡긴다
 */
export function isPlainLeftClick(e: { button: number; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey
}
