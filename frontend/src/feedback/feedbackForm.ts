/**
 * 의견 보내기 화면의 상태와 문구(결정 2026-12-02 확정 요약 표, 설계 2026-12-04). 화면 컴포넌트는 이 함수들만 부르고,
 * 분기는 여기 모아 node --test로 시험한다(DOM 시험 도구는 두지 않기로 함 — 키보드·화면낭독기는 사람이 확인).
 *
 * 상태는 입구 버튼이 들고 있다. 시트는 닫히면 내용을 지우므로(BottomSheet), 보내는 중에 닫아도 응답이 반영되고
 * 성공했는데 글이 남아 한 번 더 보내 두 번 저장되는 일이 없다.
 */
import { ApiError } from '../api/errors.ts'

/** 서버 Feedback.MAX_LENGTH와 같다(코드 포인트) */
export const FEEDBACK_MAX_LENGTH = 500

export interface FeedbackNotice {
  tone: 'error' | 'success'
  message: string
  /** "계속 안 되면 이메일로 보내 주세요" + 메일 링크 */
  mailFallback: boolean
}

export interface FeedbackState {
  text: string
  phase: 'editing' | 'sending' | 'sent'
  notice: FeedbackNotice | null
  /** 보내기 버튼 글자. 연결이 끊기는 등 다시 보내 볼 만한 실패 뒤에는 '다시 보내기' */
  submitLabel: '보내기' | '다시 보내기'
  /** notice가 보내기 전 검사 문구인지(글을 고치면 지운다). 서버 실패 문구는 고쳐도 남긴다 */
  noticeFromDraftCheck: boolean
}

export function initialFeedbackState(): FeedbackState {
  return { text: '', phase: 'editing', notice: null, submitLabel: '보내기', noticeFromDraftCheck: false }
}

/**
 * 서버와 같은 정의로 센다: 앞뒤 공백은 JS trim이 걷는 문자(서버 FeedbackService.trimLikeBrowser와 같은 집합),
 * 길이는 코드 포인트(이모지 1개 = 1자 — PostgreSQL VARCHAR와 같은 단위)
 */
export function countChars(text: string): number {
  return [...text.trim()].length
}

export function edit(state: FeedbackState, text: string): FeedbackState {
  return {
    ...state,
    text,
    notice: state.noticeFromDraftCheck ? null : state.notice,
    noticeFromDraftCheck: false,
  }
}

/**
 * 보내기를 눌렀을 때. 보낼 글(앞뒤 공백을 걷은 글)을 돌려주고, 보내면 안 되면 null.
 * 보내는 중에 또 누르면 무시한다(aria-disabled는 클릭을 막지 않는다).
 */
export function startSend(state: FeedbackState): { state: FeedbackState; send: string | null } {
  if (state.phase !== 'editing') {
    return { state, send: null }
  }
  const trimmed = state.text.trim()
  const length = [...trimmed].length
  if (length === 0 || length > FEEDBACK_MAX_LENGTH) {
    const message = length === 0 ? '의견을 적어 주세요' : `${FEEDBACK_MAX_LENGTH}자 이내로 줄여 주세요`
    return {
      state: { ...state, notice: { tone: 'error', message, mailFallback: false }, noticeFromDraftCheck: true },
      send: null,
    }
  }
  return { state: { ...state, phase: 'sending', notice: null, noticeFromDraftCheck: false }, send: trimmed }
}

/** 응답이 왔을 때. error가 null이면 성공 */
export function finishSend(state: FeedbackState, error: unknown): FeedbackState {
  if (error == null) {
    return {
      ...initialFeedbackState(),
      phase: 'sent',
      notice: { tone: 'success', message: '보냈어요, 고마워요', mailFallback: false },
    }
  }
  const { message, retry } = failureOf(error)
  return {
    ...state,
    phase: 'editing',
    notice: { tone: 'error', message, mailFallback: true },
    submitLabel: retry ? '다시 보내기' : '보내기',
    noticeFromDraftCheck: false,
  }
}

/** 시트를 닫았을 때. 성공 안내를 본 뒤면 처음으로, 보내는 중·실패면 그대로 둔다(다시 열면 이어서) */
export function closed(state: FeedbackState): FeedbackState {
  return state.phase === 'sent' ? initialFeedbackState() : state
}

/** 서버 code로 가른다. 상태 코드로 가르면 Nginx 속도 제한(429 RATE_LIMIT_EXCEEDED)이 '내일'로 보인다 */
function failureOf(error: unknown): { message: string; retry: boolean } {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'FEEDBACK_REJECTED':
        return { message: '보내지 못했어요. 다시 시도해 주세요.', retry: false }
      case 'FEEDBACK_DAILY_LIMIT_EXCEEDED':
        return { message: '오늘은 더 보낼 수 없어요. 내일 다시 보내 주세요.', retry: false }
      case 'FEEDBACK_CLOSED_TODAY':
        return { message: '지금은 의견을 받을 수 없어요. 내일 다시 보내 주세요.', retry: false }
    }
  }
  // 그 밖의 서버 오류·Nginx 제한·연결 끊김. 끊김이면 이미 저장됐을 수도 있어 글을 남기고 다시 보낼지는 사람이 고른다
  return { message: '보내지 못했어요', retry: true }
}
