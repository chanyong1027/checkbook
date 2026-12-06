import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ApiError } from '../api/errors.ts'
import {
  FEEDBACK_MAX_LENGTH,
  closed,
  countChars,
  edit,
  finishSend,
  initialFeedbackState,
  startSend,
} from './feedbackForm.ts'

// 본문은 모두 합성 문장이다

test('글자 수는 앞뒤 공백을 걷은 뒤 코드 포인트로 센다(서버와 같은 정의)', () => {
  assert.equal(countChars('  화면이 느려요 \n'), 7)
  // 이모지는 UTF-16으로 2자지만 1자로 센다
  assert.equal(countChars('📚'.repeat(3)), 3)
  // NBSP·BOM도 trim이 걷는다
  assert.equal(countChars(' 가﻿'), 1)
})

test('빈 글은 보내지 않고 "의견을 적어 주세요"', () => {
  const { state, send } = startSend(edit(initialFeedbackState(), '   \n'))

  assert.equal(send, null)
  assert.equal(state.phase, 'editing')
  assert.equal(state.notice?.message, '의견을 적어 주세요')
})

test('500자는 보내고 501자는 보내지 않는다', () => {
  const ok = startSend(edit(initialFeedbackState(), '가'.repeat(FEEDBACK_MAX_LENGTH)))
  assert.equal(ok.send, '가'.repeat(500))
  assert.equal(ok.state.phase, 'sending')

  const over = startSend(edit(initialFeedbackState(), '📚'.repeat(501)))
  assert.equal(over.send, null)
  assert.equal(over.state.notice?.message, '500자 이내로 줄여 주세요')
})

test('보내는 글은 앞뒤 공백을 걷은 글이다(서버 원문 상한과 맞물림)', () => {
  const { send } = startSend(edit(initialFeedbackState(), '\n  합성 의견  \n\n'))

  assert.equal(send, '합성 의견')
})

test('보내는 중에 다시 누르면 무시한다(연타 중복 저장 막기)', () => {
  const first = startSend(edit(initialFeedbackState(), '합성 의견'))
  const second = startSend(first.state)

  assert.equal(second.send, null)
  assert.equal(second.state, first.state)
})

test('성공하면 글을 비우고 성공 상태가 된다', () => {
  const { state } = startSend(edit(initialFeedbackState(), '합성 의견'))
  const done = finishSend(state, null)

  assert.equal(done.phase, 'sent')
  assert.equal(done.text, '')
  assert.equal(done.notice?.message, '보냈어요, 고마워요')
})

test('보내는 중에 시트를 닫아도 결과가 남고, 성공을 본 뒤 닫으면 빈 입력칸부터', () => {
  // 상태는 입구 버튼이 들고 있어 시트가 닫혀도 응답이 반영된다
  const { state } = startSend(edit(initialFeedbackState(), '합성 의견'))
  const closedWhileSending = closed(state)
  assert.equal(closedWhileSending.phase, 'sending')

  // 닫힌 채 성공하면 다음에 열 때 성공 안내를 본다
  const done = finishSend(closedWhileSending, null)
  assert.equal(done.phase, 'sent')

  // 성공 안내를 보고 닫으면 처음으로
  const next = closed(done)
  assert.equal(next.phase, 'editing')
  assert.equal(next.text, '')
  assert.equal(next.notice, null)
})

test('실패한 채 닫았다 열면 글과 문구가 그대로다', () => {
  const state = failed(new ApiError('x', 500))

  assert.equal(closed(state), state)
})

function failed(error: unknown) {
  const { state } = startSend(edit(initialFeedbackState(), '합성 의견'))
  return finishSend(state, error)
}

test('어떤 실패든 적은 글을 남기고 메일 대안을 보인다', () => {
  const cases: [unknown, string, string][] = [
    [new ApiError('x', 400, 'FEEDBACK_REJECTED'), '보내지 못했어요. 다시 시도해 주세요.', '보내기'],
    [new ApiError('x', 429, 'FEEDBACK_DAILY_LIMIT_EXCEEDED'), '오늘은 더 보낼 수 없어요. 내일 다시 보내 주세요.', '보내기'],
    [new ApiError('x', 503, 'FEEDBACK_CLOSED_TODAY'), '지금은 의견을 받을 수 없어요. 내일 다시 보내 주세요.', '보내기'],
    // Nginx 속도 제한도 429다 — '내일'이 아니라 다시 보내기
    [new ApiError('x', 429, 'RATE_LIMIT_EXCEEDED'), '보내지 못했어요', '다시 보내기'],
    [new ApiError('x', 500, 'INTERNAL_SERVER_ERROR'), '보내지 못했어요', '다시 보내기'],
    // 연결이 끊김(이미 저장됐을 수도 있어 다시 보낼지는 사람이 고른다)
    [new TypeError('Failed to fetch'), '보내지 못했어요', '다시 보내기'],
  ]
  for (const [error, message, submitLabel] of cases) {
    const state = failed(error)
    assert.equal(state.phase, 'editing', message)
    assert.equal(state.text, '합성 의견', message)
    assert.equal(state.notice?.message, message)
    assert.equal(state.notice?.tone, 'error', message)
    assert.equal(state.notice?.mailFallback, true, message)
    assert.equal(state.submitLabel, submitLabel, message)
  }
})

test('글을 고치면 보내기 전 검사 문구는 사라지고 실패 문구는 남는다', () => {
  const empty = startSend(edit(initialFeedbackState(), '')).state
  assert.equal(edit(empty, '합').notice, null)

  const afterFailure = failed(new ApiError('x', 500))
  assert.equal(edit(afterFailure, '합성 의견 고침').notice?.message, '보내지 못했어요')
})
