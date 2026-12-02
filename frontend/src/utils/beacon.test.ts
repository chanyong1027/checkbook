import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ErrorFilter, beaconUrl, hasSavedLibraries, isOutKind, localDay, outParamsOf, rejectionMessage, visitBucket, visitParams } from './beacon.ts'

test('재방문 구간: 처음이면 new, 그 뒤는 며칠 만인지', () => {
  const today = '2026-12-10'
  assert.equal(visitBucket(null, today), 'new')
  assert.equal(visitBucket('2026-12-10', today), '0d')
  assert.equal(visitBucket('2026-12-09', today), '1d')
  assert.equal(visitBucket('2026-12-08', today), '7d')
  assert.equal(visitBucket('2026-12-03', today), '7d')
  assert.equal(visitBucket('2026-12-02', today), '30d')
  assert.equal(visitBucket('2026-11-10', today), '30d')
  assert.equal(visitBucket('2026-11-09', today), 'old')
  // 기기 시계가 뒤로 가도 '오늘'로 본다
  assert.equal(visitBucket('2026-12-11', today), '0d')
})

test('재방문 구간: 저장값이 깨졌으면 na', () => {
  assert.equal(visitBucket('garbage', '2026-12-10'), 'na')
  assert.equal(visitBucket('2026-1-5', '2026-12-10'), 'na')
})

test('로컬 날짜는 YYYY-MM-DD', () => {
  assert.equal(localDay(new Date(2026, 0, 5, 23, 59)), '2026-01-05')
})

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

test('방문: 탭당 한 번, 처음이면 날짜를 남기고 다음 탭은 며칠 만인지', () => {
  const local = memoryStore()
  const tab1 = memoryStore()
  assert.deepEqual(visitParams(local, tab1, '2026-12-03'), { t: 'visit', r: 'new', lib: '0' })
  assert.equal(visitParams(local, tab1, '2026-12-03'), null) // 같은 탭 새로고침
  assert.equal(local.map.get('cb_first_day'), '2026-12-03')
  assert.deepEqual(visitParams(local, memoryStore(), '2026-12-05'), { t: 'visit', r: '7d', lib: '0' })
})

test('방문: 내 도서관 설정이 있으면 lib=1이고 설정 저장소는 고치지 않는다', () => {
  const prefs = JSON.stringify({ version: 1, publicLibraries: [{ libCode: '111', name: 'x' }], eLibraryIds: [], referenceLibrary: null })
  const local = memoryStore({ checkbook_preferences_v1: prefs })
  assert.equal(visitParams(local, memoryStore(), '2026-12-03')?.lib, '1')
  assert.equal(local.map.get('checkbook_preferences_v1'), prefs)
  const legacy = memoryStore({ checkbook_elib_ids: '[1,2]' })
  assert.equal(visitParams(legacy, memoryStore(), '2026-12-03')?.lib, '1')
  assert.equal(legacy.map.get('checkbook_elib_ids'), '[1,2]') // 옛 값 옮기기는 앱이 한다
})

test('방문: 저장소가 막히거나 던져도 신호는 만든다', () => {
  const throwing = {
    getItem: () => { throw new Error('SecurityError') },
    setItem: () => { throw new Error('SecurityError') },
    removeItem: () => {},
  }
  assert.deepEqual(visitParams(null, null, '2026-12-03'), { t: 'visit', r: 'na', lib: '0' })
  assert.deepEqual(visitParams(throwing, throwing, '2026-12-03'), { t: 'visit', r: 'na', lib: '0' })
  assert.deepEqual(visitParams(memoryStore({ checkbook_preferences_v1: '{broken' }), memoryStore(), '2026-12-03'),
    { t: 'visit', r: 'new', lib: '0' })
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
