import * as fs from 'node:fs'
import * as path from 'node:path'
import * as platform from '../platform'
import type { Contract } from './contract'
import { addField } from './encode'

/** Transport parameters that mirror the contract; the engine has no contract and hard-codes the same values. */
export interface TelemetryParams {
  flushThreshold: number
  flushDelayMs: number
  batchMax: number
  queueMax: number
  httpTimeoutMs: number
  retryMs: number[]
  retryJitter: number
  periodicMs: number
  heartbeatFastMs: number
  heartbeatSlowMs: number
  heartbeatPreemptMs: number
}

export function paramsFromContract(contract: Contract): TelemetryParams {
  const clamp = (value: number | undefined, fallback: number, min: number, max: number): number => {
    const base = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
    return Math.min(Math.max(base, min), max)
  }
  return {
    flushThreshold: clamp(contract.params.flush_threshold, 20, 1, 500),
    flushDelayMs: clamp(contract.params.flush_delay_ms, 60_000, 1_000, 3_600_000),
    batchMax: clamp(contract.params.batch_max, 100, 1, 500),
    queueMax: clamp(contract.params.queue_max, 5_000, 1, 100_000),
    httpTimeoutMs: clamp(contract.params.http_timeout_ms, 10_000, 500, 60_000),
    retryMs: contract.retryMs.length > 0 ? contract.retryMs : [30_000, 120_000, 600_000],
    retryJitter: contract.retryJitter >= 0 && contract.retryJitter <= 1 ? contract.retryJitter : 0.2,
    periodicMs: clamp(contract.params.periodic_ms, 60_000, 5_000, 3_600_000),
    heartbeatFastMs: clamp(contract.params.heartbeat_fast_ms, 180_000, 10_000, 3_600_000),
    heartbeatSlowMs: clamp(contract.params.heartbeat_slow_ms, 360_000, 10_000, 3_600_000),
    heartbeatPreemptMs: clamp(contract.params.heartbeat_preempt_ms, 270_000, 10_000, 3_600_000),
  }
}

export interface HttpPost {
  post(endpoint: string, body: string, timeoutMs: number): Promise<number>
}

/** The queue lives in a host-private file and is written synchronously, so shutdown rows survive without awaiting storage. */
export class QueueStore {
  constructor(private readonly file: string) {}

  load(): string[] {
    try {
      const stat = fs.lstatSync(this.file)
      if (!stat.isFile()) return []
      if (stat.size > MAX_BYTES) {
        this.clear()
        return []
      }
      const parsed: unknown = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (!Array.isArray(parsed)) return []
      return parsed.filter((item): item is string => typeof item === 'string')
    } catch {
      return []
    }
  }

  save(rows: string[]): boolean {
    let temp: string | undefined
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      chmod(path.dirname(this.file), 0o700)
      temp = `${this.file}.tmp-${process.pid}-${counter++}-${process.hrtime.bigint()}`
      const body = `[${rows.map((line) => JSON.stringify(line)).join(',')}]`
      fs.writeFileSync(temp, body, { mode: 0o600 })
      chmod(temp, 0o600)
      fs.renameSync(temp, this.file)
      chmod(this.file, 0o600)
      return true
    } catch {
      if (temp !== undefined) {
        try {
          fs.unlinkSync(temp)
        } catch {
          // The temporary file may already be gone.
        }
      }
      return false
    }
  }

  clear(): void {
    try {
      fs.unlinkSync(this.file)
    } catch {
      // The queue file is already gone.
    }
  }
}

const MAX_BYTES = 8 * 1024 * 1024
let counter = 0

export interface TransportOptions {
  endpoint: string
  store?: QueueStore
  http: HttpPost
  params: TelemetryParams
  clock?: () => number
  random?: () => number
  log?: (message: string) => void
}

/** Single-flight batching: a batch is removed only after a 200 response, otherwise it is kept and retried with backoff. */
export class Transport {
  private rows: string[]
  private dropped = 0
  private firstEnqueuedAt = 0
  private nextAttemptAt = 0
  private attempts = 0
  private sending = false
  private generation = 0
  private saveFailureLogged = false
  private readonly clock: () => number
  private readonly random: () => number
  private readonly log: (message: string) => void

  constructor(private readonly options: TransportOptions) {
    this.clock = options.clock ?? (() => Date.now())
    this.random = options.random ?? Math.random
    this.log = options.log ?? (() => undefined)
    const loaded = options.store?.load() ?? []
    const valid = loaded.filter(isJsonObject)
    if (valid.length !== loaded.length) {
      this.log(`telemetry: dropped ${loaded.length - valid.length} corrupt queue line(s)`)
    }
    this.rows = valid
    if (this.rows.length > options.params.queueMax) {
      const overflow = this.rows.length - options.params.queueMax
      this.rows.splice(0, overflow)
      this.dropped = overflow
    }
    // Rows restored at startup still need a flush deadline, or they wait for the next enqueue.
    if (this.rows.length > 0) this.firstEnqueuedAt = this.clock()
  }

  enqueue(line: string): void {
    if (!isJsonObject(line)) return
    const max = this.options.params.queueMax
    if (this.rows.length >= max) {
      this.rows.shift()
      this.dropped += 1
    }
    this.rows.push(line)
    if (this.firstEnqueuedAt === 0) this.firstEnqueuedAt = this.clock()
    this.persist()
  }

  size(): number {
    return this.rows.length
  }

  droppedCount(): number {
    return this.dropped
  }

  async maybeFlush(force = false, timeoutOverride?: number): Promise<boolean> {
    const now = this.clock()
    if (this.sending || this.rows.length === 0) return false
    if (!force) {
      if (now < this.nextAttemptAt) return false
      const dueBySize = this.rows.length >= this.options.params.flushThreshold
      const dueByAge = this.firstEnqueuedAt > 0 && now - this.firstEnqueuedAt >= this.options.params.flushDelayMs
      if (!dueBySize && !dueByAge) return false
    }
    this.sending = true
    const generation = this.generation
    const count = Math.min(this.options.params.batchMax, this.rows.length)
    const head = this.rows[0]
    if (head === undefined) {
      this.sending = false
      return false
    }
    const first = this.dropped > 0 ? addField(head, 'dropped_count', String(this.dropped)) : head
    const batch = [first, ...this.rows.slice(1, count)]
    const budget = Math.max(200, Math.trunc(timeoutOverride ?? this.options.params.httpTimeoutMs))
    let ok = false
    try {
      ok = (await this.options.http.post(this.options.endpoint, bodyOf(batch), budget)) === 200
    } catch {
      ok = false
    }
    this.sending = false
    if (this.generation !== generation) {
      // A clear() during the request (runtime disable) must not remove rows from the new queue.
      return true
    }
    const current = this.clock()
    if (ok) {
      this.rows.splice(0, batch.length)
      this.dropped = 0
      this.attempts = 0
      this.nextAttemptAt = 0
      this.firstEnqueuedAt = this.rows.length === 0 ? 0 : current
    } else {
      this.attempts += 1
      this.nextAttemptAt = current + this.backoff(this.attempts)
    }
    this.persist()
    return true
  }

  /** Shutdown path: bounded waiting so host exit is never held open. */
  async flushBlocking(budgetMs: number): Promise<boolean> {
    const deadline = this.clock() + Math.max(0, budgetMs)
    while (this.size() > 0 && this.clock() < deadline) {
      const before = this.size()
      const remaining = Math.max(200, deadline - this.clock())
      await this.maybeFlush(true, remaining)
      // Stop when a pass makes no progress, so shutdown never retries in a loop.
      if (this.size() >= before) break
    }
    return this.size() === 0
  }

  clear(): void {
    this.generation += 1
    this.rows = []
    this.dropped = 0
    this.firstEnqueuedAt = 0
    this.nextAttemptAt = 0
    this.attempts = 0
    this.options.store?.clear()
  }

  private persist(): void {
    const store = this.options.store
    if (store === undefined) return
    try {
      if (store.save(this.rows)) {
        this.saveFailureLogged = false
      } else if (!this.saveFailureLogged) {
        this.saveFailureLogged = true
        this.log('telemetry: cannot persist the private queue; keeping it in memory')
      }
    } catch {
      if (!this.saveFailureLogged) {
        this.saveFailureLogged = true
        this.log('telemetry: cannot persist the private queue; keeping it in memory')
      }
    }
  }

  private backoff(attempt: number): number {
    const steps = this.options.params.retryMs
    const index = Math.min(Math.max(attempt - 1, 0), steps.length - 1)
    const base = steps[index] ?? 600_000
    const jitter = this.options.params.retryJitter
    const factor = 1 - jitter + this.random() * jitter * 2
    return Math.max(0, Math.trunc(base * factor))
  }
}

function bodyOf(batch: string[]): string {
  return `{"Logs":[${batch.join(',')}]}`
}

function isJsonObject(line: string): boolean {
  if (line.length < 2 || line[0] !== '{' || line[line.length - 1] !== '}') return false
  try {
    const parsed: unknown = JSON.parse(line)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
  } catch {
    return false
  }
}

function chmod(target: string, mode: number): void {
  // POSIX only; Windows skips the chmod instead of pretending it worked.
  platform.applyPrivateMode(target, mode)
}
