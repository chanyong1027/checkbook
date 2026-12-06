import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { ApiError } from './errors.ts'
import { getNearbyLibraryBatch, getOffStores, searchBooks, sendFeedback } from './index.ts'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

test('searchBooks throws backend message instead of raw JSON body', async () => {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        code: 'INVALID_SEARCH_KEYWORD',
        message: '검색어를 입력해주세요.',
        timestamp: '2026-04-27T14:35:38.561171792',
      }),
      {
        status: 400,
        headers: {
          'Content-Type': 'application/json',
        },
      },
    )) as typeof fetch

  await assert.rejects(
    () => searchBooks(''),
    (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.equal(err.message, '검색어를 입력해주세요.')
      return true
    },
  )
})

test('주변 도서관·가까운 매장 요청은 좌표를 소수 셋째 자리로 줄여 보낸다', async () => {
  const urls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input))
    return new Response(JSON.stringify({ items: [], nextOffset: null, stopReason: 'NONE' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch

  await getNearbyLibraryBatch('9788936434120', { lat: 37.566535, lon: 126.977969 }, 0)
  await getOffStores('9788936434120', 37.566535, 126.977969)

  for (const url of urls) {
    const params = new URL(url, 'http://localhost').searchParams
    assert.equal(params.get('lat'), '37.567')
    assert.equal(params.get('lon'), '126.978')
  }
})

test('의견 보내기는 JSON POST이고, 201 본문 없음을 성공으로 본다', async () => {
  const calls: { url: string; init?: RequestInit }[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return new Response(null, { status: 201 })
  }) as typeof fetch

  await sendFeedback('합성 의견', 'DETAIL')

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/api/feedback')
  assert.equal(calls[0].init?.method, 'POST')
  assert.equal(new Headers(calls[0].init?.headers).get('Content-Type'), 'application/json')
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { content: '합성 의견', source: 'DETAIL' })
  // no-referrer면 같은 출처라도 Origin: null로 가 서버 CORS가 403을 준다
  assert.equal(calls[0].init?.referrerPolicy, undefined)
})

test('의견 보내기 실패는 서버 code를 가진 ApiError다', async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ code: 'FEEDBACK_DAILY_LIMIT_EXCEEDED', message: '오늘은 더 보낼 수 없어요.' }), {
      status: 429,
      headers: { 'Content-Type': 'application/json', 'Retry-After': '3600' },
    })) as typeof fetch

  await assert.rejects(
    () => sendFeedback('합성 의견', 'HEADER'),
    (err: unknown) => {
      assert.ok(err instanceof ApiError)
      assert.equal(err.status, 429)
      assert.equal(err.code, 'FEEDBACK_DAILY_LIMIT_EXCEEDED')
      return true
    },
  )
})

test('의견 보내기는 201·204만 성공이다 — 공용 와이파이 인증 페이지 같은 200 HTML을 성공으로 보지 않는다', async () => {
  globalThis.fetch = (async () =>
    new Response('<html>로그인</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })) as typeof fetch

  await assert.rejects(
    () => sendFeedback('합성 의견', 'HEADER'),
    (err: unknown) => {
      assert.ok(err instanceof ApiError)
      assert.equal(err.status, 200)
      assert.equal(err.code, undefined)
      return true
    },
  )
})

test('의견 보내기는 응답이 오지 않으면 제한 시간 뒤 실패로 끝난다(보내는 중에서 멈추지 않게)', async () => {
  let aborted = false
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      // 응답하지 않는 네트워크: 중단 신호가 올 때만 끝난다
      init?.signal?.addEventListener('abort', () => {
        aborted = true
        reject(init.signal?.reason)
      })
    })) as typeof fetch

  await assert.rejects(() => sendFeedback('합성 의견', 'HEADER', 20))
  assert.equal(aborted, true)
})
