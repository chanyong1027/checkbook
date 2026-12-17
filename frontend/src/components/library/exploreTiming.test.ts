import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { LibraryState, PublicLibraryBatchItem, PublicLibraryBatchResponse } from '../../types'
import { runExploreRound } from './exploreLoop.ts'
import { RoundRecorder, type RoundKind, type RoundTiming } from './exploreTiming.ts'
import { INITIAL_STATE, type ExplorerState } from './nearbyExplorer.ts'

function item(n: number, state: LibraryState): PublicLibraryBatchItem {
  return {
    libCode: `L${n}`, name: `L${n}`, address: null, latitude: 37.5, longitude: 127.0,
    distanceKm: n / 10, homepage: null, state, reason: null, searchLink: null,
  }
}

/** 한 배치: 걸린 ms와 5곳의 상태(또는 던질 오류, 형태가 다른 응답) */
interface Step { ms: number; states?: LibraryState[]; error?: Error; broken?: boolean }

const none: LibraryState[] = ['NOT_HELD', 'NOT_HELD', 'NOT_HELD', 'NOT_HELD', 'NOT_HELD']
const one: LibraryState[] = ['AVAILABLE', 'NOT_HELD', 'NOT_HELD', 'NOT_HELD', 'NOT_HELD']

/** 훅(useNearbyExplorer)과 같은 순서로 실제 탐색 고리에 시간 기록을 물린다 */
async function run(steps: Step[], opts: { kind?: RoundKind; from?: ExplorerState; startMs?: number } = {}) {
  let clock = opts.startMs ?? 1000
  const from = opts.from ?? INITIAL_STATE
  const recorder = new RoundRecorder(opts.kind ?? 'first', from, clock)
  let call = 0
  const result = await runExploreRound(from, {
    now: () => clock,
    isCancelled: () => false,
    onBatch: s => recorder.shown(s, clock),
    fetchBatch: async offset => {
      const step = steps[call++]
      recorder.batchStarted(clock)
      try {
        clock += step.ms
        if (step.error) throw step.error
        if (step.broken) return {} as PublicLibraryBatchResponse
        const last = call === steps.length
        return {
          items: step.states!.map((s, i) => item(offset + i, s)), nextOffset: last ? null : offset + 5, stopReason: 'NONE',
        } as PublicLibraryBatchResponse
      } finally {
        recorder.batchEnded(clock)
      }
    },
  })
  assert.equal(result.cancelled, false)
  if (result.cancelled) throw new Error('unreachable')
  return { timing: recorder.finish(result.stop, clock)!, recorder, state: result.state, clock }
}

const pick = (t: RoundTiming) => [t.firstResultMs, t.firstResultBatch, t.slowestBatchMs]

test('A: 네 번째에서 처음 찾음, 왕복이 많아서 늦음', async () => {
  const { timing } = await run([{ ms: 500, states: none }, { ms: 500, states: none }, { ms: 550, states: none }, { ms: 550, states: one }])
  assert.deepEqual(pick(timing), [2100, 4, 550])
  assert.deepEqual([timing.end, timing.batches, timing.checked, timing.found, timing.unknown], ['EXHAUSTED', 4, 20, 1, 0])
})

test('B: 같은 시각이어도 한 번이 유난히 느린 경우를 가른다', async () => {
  const { timing } = await run([{ ms: 1800, states: none }, { ms: 100, states: none }, { ms: 100, states: none }, { ms: 100, states: one }])
  assert.deepEqual(pick(timing), [2100, 4, 1800])
})

test('C: 첫 결과 뒤의 느린 배치는 첫 결과의 원인이 아니다', async () => {
  const { timing } = await run([{ ms: 400, states: one }, { ms: 500, states: none }, { ms: 1800, states: none }, { ms: 400, states: none }])
  assert.deepEqual(pick(timing), [400, 1, 400])
  assert.equal(timing.elapsedMs, 3100)
})

test('끝까지 0곳이면 첫 결과 시각은 끝난 때, 가장 느린 배치는 전체에서', async () => {
  const { timing } = await run([{ ms: 300, states: none }, { ms: 900, states: ['UNKNOWN', 'NOT_HELD', 'NOT_HELD', 'NOT_HELD', 'NOT_HELD'] }])
  assert.deepEqual(pick(timing), [1200, null, 900])
  assert.deepEqual([timing.found, timing.unknown, timing.checked], [0, 1, 10])
})

test('실패한 배치도 보낸 수와 시간에 넣는다', async () => {
  const { timing } = await run([{ ms: 300, states: none }, { ms: 700, error: new Error('503') }])
  assert.equal(timing.end, 'ERROR')
  assert.deepEqual(pick(timing), [1000, null, 700])
  assert.deepEqual([timing.batches, timing.checked], [2, 5])
})

test('형태가 다른 응답으로 ERROR가 나도 기록은 던지지 않는다', async () => {
  const { timing } = await run([{ ms: 200, broken: true }])
  assert.equal(timing.end, 'ERROR')
  assert.deepEqual([timing.batches, timing.checked, timing.found, timing.unknown], [1, 0, 0, 0])
})

test('첫 배치가 오류로 끝난 뒤의 더 찾기는 시작 상태가 같아도 더 찾기로 남는다', async () => {
  const failed = await run([{ ms: 200, error: new Error('503') }])
  assert.deepEqual(failed.state, INITIAL_STATE)
  const { timing } = await run([{ ms: 300, states: one }], { kind: 'more', from: failed.state })
  assert.equal(timing.first, false)
})

test('더 찾기는 이번 탐색에서 늘어난 것만 센다', async () => {
  const before = await run([{ ms: 300, states: ['AVAILABLE', 'UNKNOWN', 'NOT_HELD', 'NOT_HELD', 'NOT_HELD'] }])
  const from = { ...before.state, nextOffset: 5 }
  const { timing } = await run(
    [{ ms: 400, states: none }, { ms: 600, states: ['ON_LOAN', 'UNKNOWN', 'UNKNOWN', 'NOT_HELD', 'NOT_HELD'] }],
    { kind: 'more', from, startMs: 50_000 },
  )
  assert.deepEqual(pick(timing), [1000, 2, 600]) // 앞 탐색의 소장 1곳을 첫 결과로 보지 않는다
  assert.deepEqual([timing.checked, timing.found, timing.unknown], [10, 1, 2])
})

test('결과 전에 떠나면 첫 결과 시각은 없고, 진행 중이던 배치는 그때까지 걸린 시간으로 넣는다', () => {
  for (const end of ['LEFT', 'USER'] as const) {
    const r = new RoundRecorder('first', INITIAL_STATE, 0)
    r.batchStarted(0)
    r.batchEnded(300)
    r.batchStarted(310)
    const t = r.finish(end, 2500)!
    assert.deepEqual(pick(t), [null, null, 2190])
    assert.deepEqual([t.elapsedMs, t.batches], [2500, 2])
  }
})

test('결과가 나온 뒤에 떠나면 첫 결과 시각을 남긴다', () => {
  const r = new RoundRecorder('first', INITIAL_STATE, 0)
  r.batchStarted(0)
  r.batchEnded(400)
  r.shown({ found: [item(0, 'AVAILABLE')], unknown: [], seen: ['L0'], nextOffset: 5 }, 400)
  r.batchStarted(401)
  assert.deepEqual(pick(r.finish('LEFT', 3000)!), [400, 1, 400])
})

test('한 탐색은 한 번만: 떠남을 보낸 뒤 돌아와 끝나도 다시 주지 않는다', async () => {
  const r = new RoundRecorder('first', INITIAL_STATE, 0)
  r.batchStarted(0)
  assert.equal(r.finish('LEFT', 100)?.end, 'LEFT')
  r.batchEnded(5000)
  assert.equal(r.finish('GOAL', 5000), null)
  const done = await run([{ ms: 300, states: one }])
  assert.equal(done.recorder.finish('LEFT', done.clock + 1000), null) // 끝난 뒤 화면을 떠남
})

/** 100ms에 네트워크 오류로 끝나 전송을 미뤄 둔 탐색 */
function heldError() {
  const r = new RoundRecorder('first', INITIAL_STATE, 0)
  r.batchStarted(0)
  r.batchEnded(100)
  r.hold('ERROR', 100)
  return r
}

test('미뤄 둔 오류는 끝난 때의 시간으로 한 번만 준다', () => {
  const r = heldError()
  const t = r.release()!
  assert.deepEqual([t.end, t.firstResultMs, t.elapsedMs], ['ERROR', 100, 100])
  assert.equal(r.release(), null)
  assert.equal(r.finish('LEFT', 2500), null)
})

test('미룬 사이 떠나면 LEFT로 남기되, 오류 화면을 보던 시간은 기다린 시간에 넣지 않는다', () => {
  const r = heldError()
  const t = r.finish('LEFT', 2500)!
  assert.deepEqual([t.end, t.firstResultMs, t.elapsedMs, t.slowestBatchMs], ['LEFT', null, 100, 100])
  assert.equal(r.release(), null) // 3초 타이머가 뒤늦게 와도 다시 보내지 않는다
})

test('미룬 것이 없으면 release는 아무것도 주지 않고 탐색도 끝내지 않는다', () => {
  const r = new RoundRecorder('first', INITIAL_STATE, 0)
  assert.equal(r.release(), null)
  assert.equal(r.finish('GOAL', 500)?.end, 'GOAL')
})

test('기준을 바꿔 다시 찾는 탐색은 끝나도 떠나도 기록을 주지 않는다(상세 한 번에 첫 탐색은 하나)', () => {
  const done = new RoundRecorder('restart', INITIAL_STATE, 0)
  done.batchStarted(0)
  done.batchEnded(100)
  assert.equal(done.finish('GOAL', 100), null)
  assert.equal(new RoundRecorder('restart', INITIAL_STATE, 0).finish('LEFT', 100), null)
  const failed = new RoundRecorder('restart', INITIAL_STATE, 0)
  failed.hold('ERROR', 100)
  assert.equal(failed.release(), null)
})
