import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ErrorFilter, NO_STATS_KEY, SEND_VISITOR_ID, actParams, beaconUrl, dropFirstDay, hasSavedLibraries, isOutKind, libParams, outParamsOf, outgoing,
  forgetIdIfNotSending, rejectionMessage, sendActivity, sendLibRound, setStatsOff, statsOff, visitParams,
} from './beacon.ts'
import type { RoundTiming } from '../components/library/exploreTiming.ts'
import { VISITOR_ID_KEY } from './visitorId.ts'

test('링크 종류는 정해 둔 값만 받는다', () => {
  assert.equal(isOutKind('yes24'), true)
  assert.equal(isOutKind('lib_site'), true)
  assert.equal(isOutKind('https://evil.example'), false)
  assert.equal(isOutKind(undefined), false)
})

test('비컨 주소는 쿼리를 인코딩한다', () => {
  assert.equal(beaconUrl({ t: 'out', k: 'yes24' }), '/ev?t=out&k=yes24')
  assert.equal(beaconUrl({ t: 'err', m: "a b&c" }), '/ev?t=err&m=a+b%26c')
})

const ORIGIN = 'https://checkbook.site'

test('오류: 메시지 앞 100자와 파일 이름:줄:칸', () => {
  const f = new ErrorFilter(ORIGIN)
  const long = 'TypeError: ' + 'x'.repeat(200)
  const p = f.params(long, `${ORIGIN}/assets/index-abc.js?v=1`, 1, 2345)
  assert.deepEqual(p, { t: 'err', m: long.slice(0, 100), at: 'index-abc.js:1:2345' })
})

test('오류: 같은 메시지는 한 번만, 한 페이지에 최대 5개', () => {
  const f = new ErrorFilter(ORIGIN)
  assert.ok(f.params('TypeError: a'))
  assert.equal(f.params('TypeError: a'), null)
  for (const m of ['b', 'c', 'd', 'e']) assert.ok(f.params(`TypeError: ${m}`))
  assert.equal(f.params('TypeError: f'), null)
})

test('오류: 다른 도메인·가려진 오류·ResizeObserver 경고는 보내지 않는다', () => {
  const f = new ErrorFilter(ORIGIN)
  assert.equal(f.params('Script error.'), null)
  assert.equal(f.params('TypeError: x', 'chrome-extension://abc/content.js', 1, 1), null)
  assert.equal(f.params('TypeError: x', 'https://dapi.kakao.com/v2/maps/sdk.js', 1, 1), null)
  assert.equal(f.params('ResizeObserver loop completed with undelivered notifications.'), null)
  assert.equal(f.params(''), null)
})

test('오류: 파일이 없는 오류(처리 안 된 Promise)는 메시지만', () => {
  const f = new ErrorFilter(ORIGIN)
  assert.deepEqual(f.params(rejectionMessage(new TypeError('Failed to fetch'))), { t: 'err', m: 'TypeError: Failed to fetch' })
  assert.equal(rejectionMessage('boom'), 'boom')
  assert.equal(rejectionMessage({ any: 1 }), 'unhandledrejection')
})

test('바깥 클릭: 링크는 click에서, 도서관 POST 폼은 submit에서만 한 번', () => {
  const link = { tagName: 'A', dataset: { out: 'yes24' } }
  const form = { tagName: 'FORM', dataset: { out: 'lib_site' } }
  assert.deepEqual(outParamsOf(link, false), { t: 'out', k: 'yes24' })
  assert.equal(outParamsOf(link, true), null)
  assert.equal(outParamsOf(form, false), null) // 폼 안 버튼 클릭은 세지 않는다
  assert.deepEqual(outParamsOf(form, true), { t: 'out', k: 'lib_site' })
})

test('바깥 클릭: 요약 칸은 from=sum, 모르는 종류와 표시 없는 곳은 보내지 않는다', () => {
  assert.deepEqual(outParamsOf({ tagName: 'A', dataset: { out: 'millie', outFrom: 'sum' } }, false), { t: 'out', k: 'millie', from: 'sum' })
  assert.equal(outParamsOf({ tagName: 'A', dataset: { out: 'https://x.example' } }, false), null)
  assert.equal(outParamsOf({ tagName: 'A', dataset: {} }, false), null)
  assert.equal(outParamsOf(null, false), null)
})

function memoryStore(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init))
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, v) },
    removeItem: (k: string) => { m.delete(k) },
    map: m,
  }
}

test('방문: 탭당 한 번, 처음 온 뒤 구간(r=)은 싣지 않는다', () => {
  const local = memoryStore()
  const tab1 = memoryStore()
  assert.deepEqual(visitParams(local, tab1), { t: 'visit', lib: '0' })
  assert.equal(visitParams(local, tab1), null) // 같은 탭 새로고침
  assert.deepEqual(visitParams(local, memoryStore()), { t: 'visit', lib: '0' })
  assert.equal(local.map.size, 0) // 첫 방문일을 남기지 않는다
})

test('켤 때 옛 첫 방문일(cb_first_day)을 지운다', () => {
  const local = memoryStore({ cb_first_day: '2026-12-01', cb_vid: 'x' })
  dropFirstDay(local)
  assert.equal(local.map.has('cb_first_day'), false)
  assert.equal(local.map.get('cb_vid'), 'x')
  dropFirstDay(null) // 저장소가 없어도 던지지 않는다
})

test('방문: 내 도서관 설정이 있으면 lib=1이고 설정 저장소는 고치지 않는다', () => {
  const prefs = JSON.stringify({ version: 1, publicLibraries: [{ libCode: '111', name: 'x' }], eLibraryIds: [], referenceLibrary: null })
  const local = memoryStore({ checkbook_preferences_v1: prefs })
  assert.equal(visitParams(local, memoryStore())?.lib, '1')
  assert.equal(local.map.get('checkbook_preferences_v1'), prefs)
  const legacy = memoryStore({ checkbook_elib_ids: '[1,2]' })
  assert.equal(visitParams(legacy, memoryStore())?.lib, '1')
  assert.equal(legacy.map.get('checkbook_elib_ids'), '[1,2]') // 옛 값 옮기기는 앱이 한다
})

test('방문: 저장소가 막히거나 던져도 신호는 만든다', () => {
  const throwing = {
    getItem: () => { throw new Error('SecurityError') },
    setItem: () => { throw new Error('SecurityError') },
    removeItem: () => {},
  }
  assert.deepEqual(visitParams(null, null), { t: 'visit', lib: '0' })
  assert.deepEqual(visitParams(throwing, throwing), { t: 'visit', lib: '0' })
  assert.deepEqual(visitParams(memoryStore({ checkbook_preferences_v1: '{broken' }), memoryStore()), { t: 'visit', lib: '0' })
})

test('오류: 우리 도메인을 앞에 붙인 다른 도메인 파일은 보내지 않는다', () => {
  const f = new ErrorFilter(ORIGIN)
  assert.equal(f.params('TypeError: x', 'https://checkbook.site.evil.example/a.js', 1, 1), null)
})

test('내 도서관 설정 판단은 설정 코드와 같은 순서: 새 키가 있으면 옛 키는 보지 않는다', () => {
  const emptyNew = JSON.stringify({ version: 1, publicLibraries: [], eLibraryIds: [], referenceLibrary: null })
  assert.equal(hasSavedLibraries(memoryStore({ checkbook_preferences_v1: emptyNew, checkbook_elib_ids: '[1,2]' })), false)
  assert.equal(hasSavedLibraries(memoryStore({ checkbook_preferences_v1: '{broken', checkbook_elib_ids: '[1,2]' })), false)
  // 새 키가 없을 때만 옛 키 — 유효한 ID가 있어야 설정 있음
  assert.equal(hasSavedLibraries(memoryStore({ checkbook_elib_ids: '[]' })), false)
  assert.equal(hasSavedLibraries(memoryStore({ checkbook_elib_ids: 'not json' })), false)
  assert.equal(hasSavedLibraries(memoryStore({ checkbook_elib_ids: '[0,-1,"x"]' })), false)
  assert.equal(hasSavedLibraries(memoryStore({ checkbook_elib_ids: '[1,2,3,4,5,6]' })), true) // 5곳 넘어 고르는 중
  assert.equal(hasSavedLibraries(memoryStore()), false)
})

// 시험의 ID는 합성 값이다
const ID = '11111111-1111-4111-8111-111111111111'
const on = { gpc: false, sendId: true, newId: () => ID }

test('ID: visit·act·out에는 싣고 err에는 싣지 않는다', () => {
  const local = memoryStore()
  assert.deepEqual(outgoing({ t: 'visit', lib: '0' }, local, on), { t: 'visit', lib: '0', id: ID })
  assert.deepEqual(outgoing(actParams('search'), local, on), { t: 'act', k: 'search', id: ID })
  assert.deepEqual(outgoing({ t: 'out', k: 'yes24' }, local, on), { t: 'out', k: 'yes24', id: ID })
  assert.deepEqual(outgoing({ t: 'err', m: 'TypeError: x' }, local, on), { t: 'err', m: 'TypeError: x' })
  // 서버는 원문 키 id=의 첫 값을 읽는다
  assert.equal(beaconUrl(outgoing(actParams('detail'), local, on)!), `/ev?t=act&k=detail&id=${ID}`)
})

const ROUND: RoundTiming = {
  first: true, end: 'GOAL', firstResultMs: 639.6, firstResultBatch: 2, slowestBatchMs: 330.2, elapsedMs: 1310.4,
  batches: 2, checked: 10, found: 5, unknown: 0,
}

test('lib: 정수로 맞춰 정한 열쇠만 싣는다', () => {
  assert.equal(beaconUrl(libParams(ROUND)), '/ev?t=lib&w=1&s=GOAL&f=640&fb=2&mb=330&e=1310&bc=2&c=10&h=5&u=0')
  assert.equal(libParams({ ...ROUND, first: false }).w, '2')
})

test('lib: 없는 값은 -, 범위 밖은 자른다', () => {
  const p = libParams({
    ...ROUND, end: 'LEFT', firstResultMs: null, firstResultBatch: null,
    slowestBatchMs: -3, elapsedMs: 1e9, batches: 9, checked: 99, found: 9, unknown: 99,
  })
  assert.deepEqual(p, { t: 'lib', w: '1', s: 'LEFT', f: '-', fb: '-', mb: '0', e: '99999', bc: '4', c: '20', h: '5', u: '20' })
})

test('lib: 브라우저 ID를 싣지 않고 새로 만들지도 않는다', () => {
  const local = memoryStore()
  assert.equal('id' in outgoing(libParams(ROUND), local, on)!, false)
  assert.equal(local.map.has(VISITOR_ID_KEY), false)
  const known = memoryStore({ [VISITOR_ID_KEY]: ID })
  assert.deepEqual(outgoing(libParams(ROUND), known, on), libParams(ROUND))
  assert.equal(known.map.get(VISITOR_ID_KEY), ID)
})

test('act에는 종류만 싣는다(검색어·ISBN 없음)', () => {
  assert.deepEqual(actParams('search'), { t: 'act', k: 'search' })
  assert.deepEqual(actParams('detail'), { t: 'act', k: 'detail' })
})

test('저장소가 막혔으면 ID 없이 보낸다', () => {
  assert.deepEqual(outgoing({ t: 'out', k: 'map' }, null, on), { t: 'out', k: 'map' })
  const throwing = {
    getItem: () => { throw new Error('SecurityError') },
    setItem: () => { throw new Error('SecurityError') },
    removeItem: () => { throw new Error('SecurityError') },
  }
  assert.deepEqual(outgoing({ t: 'out', k: 'map' }, throwing, on), { t: 'out', k: 'map' })
})

test('통계 끔: 아무 신호도 보내지 않고 저장된 ID를 지운다', () => {
  const local = memoryStore({ [NO_STATS_KEY]: '1', [VISITOR_ID_KEY]: ID })
  for (const p of [{ t: 'visit', lib: '0' }, actParams('detail'), { t: 'out', k: 'map' }, { t: 'err', m: 'x' }, libParams(ROUND)]) {
    assert.equal(outgoing(p, local, on), null)
  }
  assert.equal(local.map.has(VISITOR_ID_KEY), false)
})

test('GPC(브라우저 추적 거부 신호): 보내지 않고 ID를 지운다', () => {
  const local = memoryStore({ [VISITOR_ID_KEY]: ID })
  assert.equal(outgoing(actParams('search'), local, { ...on, gpc: true }), null)
  assert.equal(local.map.has(VISITOR_ID_KEY), false)
})

test('다른 탭에서 통계를 끄면 열린 탭도 다음 전송부터 멈춘다', () => {
  const shared = memoryStore()
  assert.ok(outgoing(actParams('search'), shared, on)) // 탭 1이 보내는 중
  assert.equal(setStatsOff(shared, true), true) // 탭 2(처리방침)에서 끔
  assert.equal(outgoing(actParams('search'), shared, on), null) // 탭 1의 다음 전송
  assert.equal(setStatsOff(shared, false), true)
  assert.deepEqual(outgoing(actParams('search'), shared, on), { t: 'act', k: 'search', id: ID }) // 다시 켜면 새 ID로
})

test('통계 끔 스위치: 켜면 표시를 남기고 ID를 지우며, 끄면 표시를 지운다', () => {
  const local = memoryStore({ [VISITOR_ID_KEY]: ID })
  assert.equal(statsOff(local), false)
  setStatsOff(local, true)
  assert.equal(local.map.get(NO_STATS_KEY), '1')
  assert.equal(local.map.has(VISITOR_ID_KEY), false)
  assert.equal(statsOff(local), true)
  setStatsOff(local, false)
  assert.equal(local.map.has(NO_STATS_KEY), false)
  assert.equal(statsOff(local), false)
  // 저장소가 막혔으면 바꾸지 못했다고 알린다(스위치가 켜진 척하지 않게)
  assert.equal(setStatsOff(null, true), false)
  assert.equal(statsOff(null), false)
})

test('되돌리기 상수: 끄면 ID 없이 보내고 저장된 ID를 지운다', () => {
  assert.equal(SEND_VISITOR_ID, true) // 이 PR에서 켠다
  const local = memoryStore({ [VISITOR_ID_KEY]: ID })
  assert.deepEqual(outgoing(actParams('search'), local, { ...on, sendId: false }), { t: 'act', k: 'search' })
  assert.equal(local.map.has(VISITOR_ID_KEY), false)
  // 오류 신호만 나가도 지운다
  const errOnly = memoryStore({ [VISITOR_ID_KEY]: ID })
  assert.deepEqual(outgoing({ t: 'err', m: 'x' }, errOnly, { ...on, sendId: false }), { t: 'err', m: 'x' })
  assert.equal(errOnly.map.has(VISITOR_ID_KEY), false)
})

test('앱 시작 때 보내지 않을 브라우저(GPC·통계 끔·되돌리기)면 전송이 없어도 남은 ID를 지운다', () => {
  const cases: [Record<string, string>, { gpc: boolean; sendId: boolean }][] = [
    [{}, { gpc: true, sendId: true }],
    [{ [NO_STATS_KEY]: '1' }, { gpc: false, sendId: true }],
    [{}, { gpc: false, sendId: false }],
  ]
  for (const [init, opts] of cases) {
    const local = memoryStore({ ...init, [VISITOR_ID_KEY]: ID })
    forgetIdIfNotSending(local, opts)
    assert.equal(local.map.has(VISITOR_ID_KEY), false)
  }
  const sending = memoryStore({ [VISITOR_ID_KEY]: ID })
  forgetIdIfNotSending(sending, { gpc: false, sendId: true })
  assert.equal(sending.map.get(VISITOR_ID_KEY), ID) // 보내는 브라우저는 그대로
})

test('ID를 만드는 사이 다른 탭에서 통계를 끄면 보내지 않고 만든 ID도 남기지 않는다', () => {
  const local = memoryStore()
  const racing = {
    ...local,
    setItem: (k: string, v: string) => { local.setItem(k, v); if (k === VISITOR_ID_KEY) local.setItem(NO_STATS_KEY, '1') },
  }
  assert.equal(outgoing(actParams('search'), racing, on), null)
  assert.equal(local.map.has(VISITOR_ID_KEY), false)
})

test('보내는 길: sendActivity가 저장소·GPC를 실제로 읽고 보낸다', () => {
  const g = globalThis as Record<string, unknown>
  const savedWindow = g.window
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const local = memoryStore()
  const sent: string[] = []
  let gpc = false
  g.window = { localStorage: local }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { sendBeacon: (url: string) => { sent.push(url); return true }, get globalPrivacyControl() { return gpc } },
  })
  try {
    sendActivity('search')
    assert.equal(sent.length, 1)
    const q = new URL(sent[0], 'https://checkbook.site').searchParams
    assert.equal(sent[0].split('?')[0], '/ev')
    assert.deepEqual([...q.keys()], ['t', 'k', 'id'])
    assert.equal(q.get('id'), local.map.get(VISITOR_ID_KEY))
    assert.match(q.get('id') ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)

    sendLibRound(ROUND)
    assert.equal(sent.pop(), beaconUrl(libParams(ROUND)))
    sendLibRound(null) // 이미 보낸 탐색
    assert.equal(sent.length, 1)

    gpc = true
    sendActivity('detail')
    sendLibRound(ROUND)
    assert.equal(sent.length, 1) // GPC면 보내지 않는다
    assert.equal(local.map.has(VISITOR_ID_KEY), false)

    gpc = false
    local.setItem(NO_STATS_KEY, '1')
    sendActivity('detail')
    sendLibRound(ROUND)
    assert.equal(sent.length, 1) // 통계 끔이면 보내지 않는다
  } finally {
    g.window = savedWindow
    if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator)
    else delete g.navigator
  }
})
