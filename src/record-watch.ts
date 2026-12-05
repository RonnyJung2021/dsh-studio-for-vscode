/** Pure decision table for the engine record watchdog; pid and port probes stay with the caller. */

export const WATCH_INTERVAL_MS = 3_000

/** How long a lost record persists before the failure card appears. */
export const RECORD_LOST_GRACE_MS = 15_000

export type WatchAction = 'healthy' | 'follow' | 'wait' | 'fail'

export interface WatchRecord {
  pid: number
  port: number
}

export interface WatchInput {
  record: WatchRecord | null
  current: WatchRecord
  recordReady: boolean
  currentAlive: boolean
  /** Carry-over timestamp of when the record first went suspicious; undefined when none. */
  suspectSince: number | undefined
  now: number
  graceMs?: number
}

export interface WatchDecision {
  action: WatchAction
  suspectSince: number | undefined
}

export function decideWatch(input: WatchInput): WatchDecision {
  const grace = input.graceMs ?? RECORD_LOST_GRACE_MS
  const same =
    input.record !== null && input.record.pid === input.current.pid && input.record.port === input.current.port
  if (same) return { action: 'healthy', suspectSince: undefined }

  if (input.record !== null && input.record.pid !== input.current.pid && input.recordReady) {
    return { action: 'follow', suspectSince: undefined }
  }

  if (input.currentAlive) return { action: 'wait', suspectSince: undefined }

  if (input.suspectSince === undefined) return { action: 'wait', suspectSince: input.now }
  if (input.now - input.suspectSince >= grace) return { action: 'fail', suspectSince: undefined }
  return { action: 'wait', suspectSince: input.suspectSince }
}
