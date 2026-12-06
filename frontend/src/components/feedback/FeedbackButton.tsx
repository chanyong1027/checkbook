import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react'
import { sendFeedback, type FeedbackSource } from '../../api/index.ts'
import {
  FEEDBACK_MAX_LENGTH,
  closed,
  countChars,
  edit,
  finishSend,
  initialFeedbackState,
  startSend,
  type FeedbackState,
} from '../../feedback/feedbackForm.ts'
import { CONTACT_EMAIL } from '../PrivacyPage'
import { BottomSheet } from '../shared/BottomSheet'
import { MessageIcon } from '../shared/icons'

interface FeedbackContextValue {
  state: FeedbackState
  edit: (text: string) => void
  submit: (source: FeedbackSource) => void
  close: () => void
}

const FeedbackContext = createContext<FeedbackContextValue | null>(null)

/**
 * 의견 상태(적던 글·보내는 중·결과)는 앱에 하나만 둔다. 헤더·상세 두 입구가 같이 쓴다.
 * 입구(상세 화면)가 사라져도 남아야 한다 — 시트를 닫으려고 Android 뒤로 가기를 쓰면 책 화면을 떠나는데,
 * 그때 적은 글이나 보내는 중이던 응답이 사라지면 안 된다(PR ② 리뷰).
 */
export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<FeedbackState>(initialFeedbackState)
  // 같은 렌더 안의 연타는 둘 다 '편집 중' 상태를 본다 — 보내는 중인지는 ref로도 막는다
  const inFlight = useRef(false)
  const stateRef = useRef(state)
  stateRef.current = state

  const submit = useCallback((source: FeedbackSource) => {
    if (inFlight.current) return
    const { state: next, send } = startSend(stateRef.current)
    // 바뀐 게 없으면 갱신하지 않는다 — 응답 직후 아직 그려지지 않은 '보내는 중' 화면을 누르면, 그 낡은 상태로
    // 덮어쓰는 갱신이 응답 반영 뒤에 적용돼 '보내는 중'에서 멈춘다(PR ② 리뷰)
    if (next !== stateRef.current) setState(next)
    if (send == null) return
    inFlight.current = true
    sendFeedback(send, source)
      .then(() => setState(s => finishSend(s, null)))
      .catch(error => setState(s => finishSend(s, error)))
      .finally(() => {
        inFlight.current = false
      })
  }, [])

  const value = useMemo<FeedbackContextValue>(() => ({
    state,
    edit: text => setState(s => edit(s, text)),
    submit,
    close: () => setState(closed),
  }), [state, submit])

  return <FeedbackContext.Provider value={value}>{children}</FeedbackContext.Provider>
}

function useFeedback(): FeedbackContextValue {
  const value = useContext(FeedbackContext)
  if (!value) throw new Error('FeedbackProvider 안에서만 쓸 수 있다')
  return value
}

/** 의견 보내기 입구(결정 2026-12-02: 헤더 버튼 + 상세 끝). 상태는 FeedbackProvider가 들고 있다 */
export function FeedbackButton({ source }: { source: FeedbackSource }) {
  const feedback = useFeedback()
  const [open, setOpen] = useState(false)

  function close() {
    setOpen(false)
    feedback.close()
  }

  return (
    <>
      {source === 'HEADER' ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          // 보이는 글자('의견')를 접근 이름에 포함한다(WCAG 2.5.3)
          aria-label="의견 보내기"
          className="ml-auto inline-flex items-center gap-1.5 min-h-11 px-3 rounded-xl text-meta font-semibold text-ink-700 hover:bg-ink-50 hover:text-ink-900 transition cursor-pointer"
        >
          <MessageIcon size={18} />
          의견
        </button>
      ) : (
        <p className="pt-4 text-meta text-ink-600">
          찾던 정보를 얻으셨나요?{' '}
          {/* 페이지 바탕(surface) 위라 primary(4.25:1) 대신 primary-dark(5.6:1) */}
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="inline-flex items-center min-h-11 px-1 font-semibold text-primary-dark hover:underline underline-offset-2 cursor-pointer"
          >
            의견 보내기
          </button>
        </p>
      )}
      <FeedbackSheet
        open={open}
        state={feedback.state}
        onChange={feedback.edit}
        onSubmit={() => feedback.submit(source)}
        onClose={close}
      />
    </>
  )
}

function FeedbackSheet({
  open,
  state,
  onChange,
  onSubmit,
  onClose,
}: {
  open: boolean
  state: FeedbackState
  onChange: (text: string) => void
  onSubmit: () => void
  onClose: () => void
}) {
  const id = useId()
  const statusRef = useRef<HTMLDivElement>(null)
  const sending = state.phase === 'sending'
  const sent = state.phase === 'sent'
  const length = countChars(state.text)
  const over = length > FEEDBACK_MAX_LENGTH

  // 보내기 버튼이 사라지므로 포커스를 성공 문구로 옮긴다(읽힌 뒤 Tab으로 [닫기])
  useEffect(() => {
    if (open && sent) statusRef.current?.focus()
  }, [open, sent])

  // 닫힌 채 실패했다면 다시 열 때 문구가 처음부터 있어 알림으로 읽히지 않는다 — 열 때만 그 문구로 포커스를 옮긴다
  useEffect(() => {
    if (open && state.notice?.tone === 'error' && !state.noticeFromDraftCheck) statusRef.current?.focus()
    // 열 때 한 번만 본다(열린 채 실패하면 포커스는 보내기 버튼에 두고 알림 영역이 읽힌다)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    onSubmit()
  }

  // 메일 대안에 적은 글을 미리 채운다(모바일에서 복사하지 않아도 되게)
  const mailHref = `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent('CheckBook 의견')}&body=${encodeURIComponent(state.text.trim())}`

  return (
    <BottomSheet open={open} onClose={onClose} title="의견 보내기">
      {!sent && (
        <form onSubmit={handleSubmit} noValidate>
          <label htmlFor={`${id}-text`} className="block text-body text-ink-900 mb-2">
            불편했던 점이나 바라는 기능을 적어 주세요
          </label>
          <textarea
            id={`${id}-text`}
            value={state.text}
            onChange={e => onChange(e.target.value)}
            // 보내는 중에 고친 글은 성공하면 비워져 사라진다 — 응답이 올 때까지 고치지 못하게
            readOnly={sending}
            rows={5}
            aria-describedby={`${id}-count`}
            aria-invalid={over || undefined}
            className={`block w-full rounded-xl border px-3 py-2.5 text-body text-ink-900 resize-y focus:outline-none focus:ring-2 focus:ring-primary/40 ${
              over ? 'border-status-danger' : 'border-ink-200 focus:border-primary'
            } ${sending ? 'bg-ink-50' : ''}`}
          />
          {/* 글자마다 읽히지 않게 live가 아니다. 넘었을 때 문구는 입력칸 설명으로 읽힌다 */}
          <p id={`${id}-count`} className={`mt-1 text-right text-label ${over ? 'text-status-danger font-semibold' : 'text-ink-600'}`}>
            {over ? `${FEEDBACK_MAX_LENGTH}자 이내로 줄여 주세요 · ` : ''}
            {length}/{FEEDBACK_MAX_LENGTH}
          </p>
          {/* 보내는 중에도 바탕색을 유지한다(흐리게 하면 흰 글자 대비가 2.5:1로 떨어진다) */}
          <button
            type="submit"
            aria-disabled={sending || undefined}
            className={`mt-3 w-full min-h-12 rounded-xl font-bold text-meta text-white bg-primary transition ${
              sending ? 'cursor-wait' : 'hover:bg-primary-dark cursor-pointer'
            }`}
          >
            {sending ? '보내는 중…' : state.submitLabel}
          </button>
        </form>
      )}

      {/* 열 때부터 있는 알림 영역에 글자만 바꿔 넣는다(새로 그린 live 영역은 화면 낭독기가 흔히 안 읽는다) */}
      <div
        ref={statusRef}
        tabIndex={-1}
        role="status"
        aria-live="polite"
        className={`focus:outline-none ${state.notice ? 'mt-3' : ''}`}
      >
        {state.notice && (
          <p className={state.notice.tone === 'success' ? 'text-body font-semibold text-ink-900' : 'text-meta text-status-danger'}>
            {state.notice.message}
          </p>
        )}
        {state.notice?.mailFallback && (
          <p className="mt-1 text-meta text-ink-600">
            계속 안 되면 이메일로 보내 주세요:{' '}
            <a href={mailHref} className="font-semibold text-ink-900 underline underline-offset-2">
              {CONTACT_EMAIL}
            </a>
          </p>
        )}
      </div>

      {sent && (
        <button
          type="button"
          onClick={onClose}
          className="mt-4 w-full min-h-12 border border-ink-200 rounded-xl text-meta font-semibold text-ink-900 hover:border-ink-400 transition cursor-pointer bg-white"
        >
          닫기
        </button>
      )}
    </BottomSheet>
  )
}
