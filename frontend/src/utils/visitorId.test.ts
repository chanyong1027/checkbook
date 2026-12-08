import { test } from 'node:test'
import assert from 'node:assert/strict'
import { VISITOR_ID_KEY, isUuid, newUuid, visitorId } from './visitorId.ts'

// 시험의 ID는 합성 값이다
const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

function memoryStore(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init))
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, v) },
    removeItem: (k: string) => { m.delete(k) },
    map: m,
  }
}

test('ID: 없으면 만들어 저장하고, 있으면 그 값을 다시 쓴다', () => {
  const local = memoryStore()
  assert.equal(visitorId(local, () => A), A)
  assert.equal(local.map.get(VISITOR_ID_KEY), A)
  assert.equal(visitorId(local, () => { throw new Error('다시 만들면 안 된다') }), A)
})

test('ID: 저장값 모양이 틀리면 새로 만든다', () => {
  const local = memoryStore({ [VISITOR_ID_KEY]: 'not-a-uuid' })
  assert.equal(visitorId(local, () => B), B)
  assert.equal(local.map.get(VISITOR_ID_KEY), B)
})

test('ID: 두 탭이 동시에 만들면 다음 전송부터 저장소에 남은 하나로 모인다', () => {
  const local = memoryStore()
  // 탭 1이 A를 쓴 뒤 탭 2가 B를 써서 덮는다(나중에 쓴 값이 남는다). 실제 브라우저에서는 다른 탭의 저장이 늦게 보여
  // 탭 1의 첫 전송은 A일 수 있다 — 여기서는 다시 읽는 시점에 이미 보인 경우를 흉내 낸다
  const racing = {
    ...local,
    setItem: (k: string, v: string) => { local.setItem(k, v); local.setItem(k, B) },
  }
  assert.equal(visitorId(racing, () => A), B)
  assert.equal(visitorId(local, () => A), B) // 탭 2도 같은 값
})

test('ID: 저장소가 없거나 막혔으면 null(ID 없이 보낸다)', () => {
  assert.equal(visitorId(null, () => A), null)
  const throwing = {
    getItem: () => { throw new Error('SecurityError') },
    setItem: () => { throw new Error('SecurityError') },
    removeItem: () => {},
  }
  assert.equal(visitorId(throwing, () => A), null)
  // 읽기는 되는데 쓰기가 막힌 경우(용량 초과 등) — 저장되지 않은 값을 보내면 보낼 때마다 다른 사람이 된다
  const readOnly = { ...memoryStore(), setItem: () => { throw new Error('QuotaExceededError') } }
  assert.equal(visitorId(readOnly, () => A), null)
  // 난수를 못 만들어도 던지지 않는다
  assert.equal(visitorId(memoryStore(), () => { throw new Error('no crypto') }), null)
})

test('UUID 만들기: randomUUID가 있으면 그것, 없으면 getRandomValues로 v4', () => {
  assert.equal(newUuid({ randomUUID: () => A, getRandomValues: <T extends ArrayBufferView>(a: T) => a }), A)
  const id = newUuid({ getRandomValues: <T extends ArrayBufferView>(a: T) => { (a as unknown as Uint8Array).fill(0xff); return a } })
  assert.equal(id, 'ffffffff-ffff-4fff-bfff-ffffffffffff')
  const zero = newUuid({ getRandomValues: <T extends ArrayBufferView>(a: T) => a })
  assert.equal(zero, '00000000-0000-4000-8000-000000000000')
  assert.ok(isUuid(newUuid(crypto)))
})

test('UUID 모양: 서버 보고서가 세는 8-4-4-4-12 소문자 16진수만', () => {
  assert.ok(isUuid(A))
  assert.equal(isUuid('aaaaaaaa-1111-4111-8111-111111111111'.toUpperCase()), false) // 보고서는 대문자를 세지 않는다
  assert.equal(isUuid(`${A}x`), false)
  assert.equal(isUuid(A.replace(/-/g, '')), false)
  assert.equal(isUuid('g1111111-1111-4111-8111-111111111111'), false)
})
