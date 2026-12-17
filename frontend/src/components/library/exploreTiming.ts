/**
 * 주변 탐색 한 번에 걸린 시간을 적어 둔다(비컨 t=lib, utils/beacon.ts). 훅이 시각을 넘기고 여기서는 계산만 한다.
 * 더 찾기는 앞 탐색의 결과를 이어받으므로 시작 상태(from)보다 늘어난 것만 이번 탐색의 것으로 센다.
 * shown은 runExploreRound의 onBatch 안에서 불리고, 거기서 던지면 탐색이 ERROR로 끝난다 — 던질 수 있는 일을 하지 않는다.
 */
import type { ExploreStop, ExplorerState } from './nearbyExplorer.ts'

/** LEFT = 탐색 중 화면을 떠남(앱 안 이동·탭 닫기·새로고침) */
export type RoundEnd = ExploreStop | 'LEFT'

/**
 * first = 상세를 열고 처음 자동으로 시작한 탐색, more = 더 찾기.
 * restart = 같은 책에서 기준을 바꾸거나 멈춘 뒤 처음부터 다시 찾는 탐색. 세면 상세 한 번이 첫 탐색 여러 번이 되어 기록을 주지 않는다
 */
export type RoundKind = 'first' | 'more' | 'restart'

export interface RoundTiming {
  /** 상세를 열며 자동으로 시작한 탐색이면 true, 더 찾기면 false */
  first: boolean
  end: RoundEnd
  /** 첫 소장 도서관이 상태에 들어간 때. 못 찾고 끝났으면 끝난 때, 못 찾고 떠남·중지면 null(ms, 탐색 시작부터) */
  firstResultMs: number | null
  /** 첫 소장 도서관이 나온 배치 번호(1부터). 못 찾았으면 null */
  firstResultBatch: number | null
  /** 첫 결과가 나온 배치까지(못 찾았으면 전체) 가장 느린 배치. 진행 중이던 배치는 그때까지 걸린 시간 */
  slowestBatchMs: number
  elapsedMs: number
  /** 보낸 배치 요청 수(실패 포함) */
  batches: number
  checked: number
  found: number
  unknown: number
}

export class RoundRecorder {
  private readonly kind: RoundKind
  private readonly from: ExplorerState
  private readonly startedAt: number
  private state: ExplorerState
  private batches = 0
  private batchStartedAt: number | null = null
  private slowestBatchMs = 0
  private firstResultMs: number | null = null
  private firstResultBatch: number | null = null
  private finished = false
  private held: { end: RoundEnd; at: number } | null = null

  constructor(kind: RoundKind, from: ExplorerState, startedAt: number) {
    this.kind = kind
    this.from = from
    this.startedAt = startedAt
    this.state = from
  }

  batchStarted(at: number): void {
    this.batches++
    this.batchStartedAt = at
  }

  /** 응답을 받았거나 실패했을 때. shown보다 먼저 부른다 */
  batchEnded(at: number): void {
    if (this.batchStartedAt == null) return
    if (this.firstResultMs == null) this.slowestBatchMs = Math.max(this.slowestBatchMs, at - this.batchStartedAt)
    this.batchStartedAt = null
  }

  /** 배치 하나가 화면 상태에 들어간 때 */
  shown(state: ExplorerState, at: number): void {
    this.state = state
    if (this.firstResultMs == null && state.found.length > this.from.found.length) {
      this.firstResultMs = at - this.startedAt
      this.firstResultBatch = this.batches
    }
  }

  /** 끝났지만 아직 보내지 않는다. 그사이 떠나면 finish('LEFT')가, 아니면 release가 기록을 준다 */
  hold(end: RoundEnd, at: number): void {
    this.held = { end, at }
  }

  /** 미뤄 둔 기록. 미룬 것이 없거나 이미 보냈으면 null */
  release(): RoundTiming | null {
    return this.held && this.finish(this.held.end, this.held.at)
  }

  /**
   * 이 탐색의 기록. 한 번만 준다 — 떠남을 보낸 뒤 뒤로 가기로 돌아와 탐색이 끝나도 두 번 보내지 않게.
   * 미뤄 둔 탐색은 실제로 끝난 때까지만 잰다(오류 화면을 보던 시간은 기다린 시간이 아니다)
   */
  finish(end: RoundEnd, now: number): RoundTiming | null {
    if (this.finished) return null
    this.finished = true
    if (this.kind === 'restart') return null
    const at = this.held?.at ?? now
    this.batchEnded(at)
    const elapsedMs = at - this.startedAt
    const cutShort = end === 'LEFT' || end === 'USER'
    const knownUnknown = new Set(this.from.unknown.map(u => u.libCode))
    return {
      first: this.kind === 'first',
      end,
      firstResultMs: this.firstResultMs ?? (cutShort ? null : elapsedMs),
      firstResultBatch: this.firstResultBatch,
      slowestBatchMs: this.slowestBatchMs,
      elapsedMs,
      batches: this.batches,
      checked: this.state.seen.length - this.from.seen.length,
      found: this.state.found.length - this.from.found.length,
      unknown: this.state.unknown.filter(u => !knownUnknown.has(u.libCode)).length,
    }
  }
}
