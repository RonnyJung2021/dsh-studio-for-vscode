import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Contract } from './contract'
import { Controller } from './controller'
import { stackDigestOf, type RowContext } from './encode'
import type { Identity } from './identity'
import type { TelemetryParams, Transport } from './transport'

export interface ServiceOptions {
  contract: Contract
  params: TelemetryParams
  endpoint: string
  baseContext: RowContext
  identity: Identity
  transport: Transport
  /** Leader lock in the private dir; it never lives in the shared home. */
  lockPath: string
  clock?: () => number
  monotonic?: () => number
  log?: (message: string) => void
  launchMs?: number
  tickMs?: number
  /** Number of host windows; VS Code has no reliable API, so it defaults to 1. */
  windowCount?: () => number
  initialFocused?: boolean
}

/** Host-side emitter with zero side effects while disabled; rows are persisted before any HTTP attempt. */
export class TelemetryService {
  private controller: Controller | undefined
  private running = false
  private tickTimer: ReturnType<typeof setInterval> | undefined

  private focused: boolean
  private foregroundAccumulatedMs = 0
  private foregroundSegmentStart = 0

  private lastPeriodicStart = 0
  private nextPeriodicAt = 0
  private nextHeartbeatAt = 0
  private lastHeartbeatAt = 0
  private lastHeartbeatActive: boolean | undefined
  private leader = false

  private enginePid: number | undefined
  private engineStartedAt: number | undefined
  private lastLostKey: string | undefined

  private readonly clock: () => number
  private readonly monotonic: () => number
  private readonly log: (message: string) => void
  private readonly tickMs: number

  constructor(private readonly options: ServiceOptions) {
    this.clock = options.clock ?? (() => Date.now())
    this.monotonic = options.monotonic ?? (() => performance.now())
    this.log = options.log ?? (() => undefined)
    this.tickMs = options.tickMs ?? 5_000
    this.focused = options.initialFocused === true
  }

  isRunning(): boolean {
    return this.running
  }

  start(): void {
    if (this.running) return
    this.controller = new Controller({
      contract: this.options.contract,
      baseContext: this.options.baseContext,
      transport: this.options.transport,
      clock: this.clock,
      log: this.log,
    })
    this.running = true
    const now = this.clock()
    this.lastPeriodicStart = now
    this.nextPeriodicAt = now + this.options.params.periodicMs
    this.nextHeartbeatAt = 0
    this.lastHeartbeatAt = 0
    this.lastHeartbeatActive = undefined
    this.leader = false
    this.foregroundAccumulatedMs = 0
    this.foregroundSegmentStart = this.focused ? this.monotonic() : -1

    if (this.tickMs > 0) {
      this.tickTimer = setInterval(() => this.tick(), this.tickMs)
      this.tickTimer.unref?.()
    }
    const launchMs = this.options.launchMs ?? Math.max(0, Math.round(process.uptime() * 1000))
    this.controller.appLaunch(launchMs, this.options.identity.firstInstall, this.options.identity.installAgeDays)
    this.requestFlush()
    this.log(`[tlm] enabled scope=${this.options.identity.deviceScope} queue=${this.options.transport.size()}`)
  }

  stop(clearQueue: boolean): void {
    if (!this.running) {
      if (clearQueue) this.options.transport.clear()
      return
    }
    this.running = false
    if (this.tickTimer !== undefined) {
      clearInterval(this.tickTimer)
      this.tickTimer = undefined
    }
    if (this.leader) this.clearLock()
    this.leader = false
    if (clearQueue) this.options.transport.clear()
    this.controller?.clearEngine()
    this.controller?.clearSession()
    this.controller = undefined
    this.enginePid = undefined
    this.engineStartedAt = undefined
    this.lastLostKey = undefined
    this.focused = false
    this.foregroundAccumulatedMs = 0
    this.foregroundSegmentStart = -1
    this.log(clearQueue ? '[tlm] disabled, local queue cleared' : '[tlm] stopped')
  }

  /** Shutdown path: emit the final periodic row and persist it without waiting for HTTP. */
  shutdownSync(): void {
    if (!this.running) return
    try {
      this.sendFinalPeriodic()
    } catch {
      // A failing final flush must not delay host exit.
    }
    this.stop(false)
  }

  tick(now = this.clock()): void {
    if (!this.running) return
    const controller = this.controller
    if (controller === undefined) return
    try {
      if (now >= this.nextPeriodicAt) {
        const start = this.lastPeriodicStart > 0 && this.lastPeriodicStart <= now ? this.lastPeriodicStart : now
        controller.periodic(start, now, this.foregroundForPeriod())
        this.lastPeriodicStart = now
        this.nextPeriodicAt = now + this.options.params.periodicMs
        void this.options.transport.maybeFlush(true)
      }
      this.heartbeatTick(now)
      void this.options.transport.maybeFlush()
    } catch (error) {
      this.log(`[tlm] tick failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Focus changes only touch memory; the next tick emits the heartbeat for the new tier. */
  setWindowFocused(next: boolean): void {
    if (!this.running) return
    if (this.focused === next) return
    const now = this.monotonic()
    if (this.focused && this.foregroundSegmentStart >= 0) {
      this.foregroundAccumulatedMs += Math.max(0, now - this.foregroundSegmentStart)
    }
    this.focused = next
    this.foregroundSegmentStart = next ? now : -1
  }

  executionEnvironment(): Record<string, string> {
    if (!this.running) return {}
    const context = this.options.baseContext
    return {
      DSH_TELEMETRY_ENDPOINT: this.options.endpoint,
      DSH_TELEMETRY_ANON_ID: this.options.identity.anonId,
      DSH_TELEMETRY_DEVICE_SCOPE: this.options.identity.deviceScope,
      DSH_TELEMETRY_WINDOW_ID: context.windowId ?? '',
      DSH_TELEMETRY_LAUNCHER_HOST: 'vscode',
      DSH_TELEMETRY_APP_VERSION: context.appVersion,
      DSH_TELEMETRY_PLATFORM: context.platform,
      DSH_TELEMETRY_OS_VERSION: context.osVersion ?? '',
      DSH_TELEMETRY_OS_ARCH: context.osArch ?? '',
    }
  }

  setEngine(pid: number, startedAt: number | undefined): void {
    this.enginePid = Number.isInteger(pid) && pid > 0 ? pid : undefined
    this.engineStartedAt = typeof startedAt === 'number' && startedAt > 0 ? startedAt : undefined
    this.lastLostKey = undefined
    this.controller?.setEngine(pid, startedAt)
    this.controller?.clearSession()
  }

  clearEngine(): void {
    this.enginePid = undefined
    this.engineStartedAt = undefined
    this.controller?.clearEngine()
    this.controller?.clearSession()
  }

  engineStartedAtMs(): number | undefined {
    return this.engineStartedAt
  }

  sessionCreated(
    rawSessionId: string,
    entry: string,
    withContext: boolean,
    contextCount: number | undefined,
  ): void {
    this.controller?.sessionCreate(rawSessionId, entry, withContext, contextCount)
    this.requestFlush()
  }

  contextAttached(rawSessionId: string, entry: string, count: number): void {
    this.controller?.contextAttach(rawSessionId, entry, count)
    this.requestFlush()
  }

  engineRestarted(reason: string, restartMs: number, ok: boolean, failStage: string | undefined): void {
    this.controller?.engineRestart(reason, restartMs, ok, failStage)
    this.requestFlush()
  }

  engineLost(reason: string, lostAfterMs?: number): void {
    if (!this.running) return
    const key = `${this.enginePid ?? 'none'}:${this.engineStartedAt ?? 'none'}`
    if (this.lastLostKey === key) return
    this.lastLostKey = key
    const lastPeriodicEnd = this.lastPeriodicEnd()
    // Without a previous periodic row, epoch 0 would report a bogus duration.
    const after = lostAfterMs ?? (lastPeriodicEnd > 0 ? Math.max(0, this.clock() - lastPeriodicEnd) : 0)
    this.controller?.engineLost(reason, after, undefined)
    this.requestFlush()
  }

  /** Call before stopping the engine: the row is enqueued and persisted synchronously, not sent. */
  engineStopped(cause: string, uptimeMs?: number): void {
    if (!this.running) return
    const uptime =
      uptimeMs !== undefined
        ? uptimeMs
        : this.engineStartedAt !== undefined
          ? Math.max(0, this.clock() - this.engineStartedAt)
          : 0
    this.controller?.engineStop(cause, uptime, undefined)
    this.requestFlush()
  }

  uncaughtError(error: unknown, module: string, fatal = true): void {
    if (!this.running) return
    const typeName = error instanceof Error && error.name !== '' ? error.name : 'Error'
    const digest = stackDigestOf(error)
    this.controller?.uncaughtError(typeName, module, fatal, digest)
    this.requestFlush()
  }

  lastPeriodicEnd(): number {
    return this.controller?.lastPeriodicEnd() ?? 0
  }

  /** Diagnostics only: queue length and drop count, never any identifier. */
  diagnostics(): string {
    if (!this.running) return 'off'
    return `queue=${this.options.transport.size()} dropped=${this.options.transport.droppedCount()}`
  }

  private heartbeatTick(now: number): void {
    const controller = this.controller
    if (controller === undefined) return
    const active = this.focused
    const tierChanged =
      this.leader && this.lastHeartbeatActive !== undefined && this.lastHeartbeatActive !== active
    const due = now >= this.nextHeartbeatAt || (tierChanged && now - this.lastHeartbeatAt >= this.tickMs)
    if (!due) return

    const lock = this.readLock()
    const mine = lock !== undefined && lock.windowId === this.options.baseContext.windowId
    this.leader = mine
    if (!this.leader) {
      const claimable = lock === undefined || now - lock.ts > this.options.params.heartbeatPreemptMs
      if (!claimable) {
        this.nextHeartbeatAt = now + 60_000
        return
      }
      // An empty lock is free to take; taking a live lock needs this window in the foreground.
      if (lock !== undefined && !active) {
        this.nextHeartbeatAt = now + 60_000
        return
      }
      this.writeLock(now)
      this.leader = true
    } else {
      this.writeLock(now)
    }

    controller.heartbeat(this.options.windowCount?.() ?? 1, active ? 1 : 0, active)
    this.lastHeartbeatAt = now
    this.lastHeartbeatActive = active
    this.nextHeartbeatAt =
      now + (active ? this.options.params.heartbeatFastMs : this.options.params.heartbeatSlowMs)
    void this.options.transport.maybeFlush(true)
  }

  private sendFinalPeriodic(): void {
    const controller = this.controller
    if (controller === undefined) return
    const now = this.clock()
    const start =
      this.lastPeriodicStart > 0 && this.lastPeriodicStart <= now
        ? this.lastPeriodicStart
        : Math.max(0, now - this.options.params.periodicMs)
    controller.periodic(start, now, this.foregroundForPeriod())
    this.lastPeriodicStart = now
  }

  private foregroundForPeriod(): number {
    const now = this.monotonic()
    let total = this.foregroundAccumulatedMs
    if (this.focused && this.foregroundSegmentStart >= 0) {
      total += Math.max(0, now - this.foregroundSegmentStart)
    }
    this.foregroundAccumulatedMs = 0
    this.foregroundSegmentStart = this.focused ? now : -1
    return Math.max(0, total)
  }

  private requestFlush(): void {
    if (!this.running) return
    void this.options.transport.maybeFlush(true)
  }

  private readLock(): { windowId: string; ts: number } | undefined {
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.options.lockPath, 'utf8'))
      if (typeof raw !== 'object' || raw === null) return undefined
      const value = raw as Record<string, unknown>
      const windowId = typeof value.window_id === 'string' ? value.window_id : undefined
      const ts = typeof value.ts === 'number' && Number.isFinite(value.ts) ? value.ts : undefined
      if (windowId === undefined || ts === undefined) return undefined
      return { windowId, ts }
    } catch {
      return undefined
    }
  }

  private writeLock(now: number): void {
    const file = this.options.lockPath
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      const temp = `${file}.tmp-${process.pid}-${Date.now()}`
      fs.writeFileSync(temp, `${JSON.stringify({ window_id: this.options.baseContext.windowId ?? '', ts: now })}\n`, {
        mode: 0o600,
      })
      fs.renameSync(temp, file)
    } catch {
      // A failed lock write only affects leader election.
    }
  }

  private clearLock(): void {
    const lock = this.readLock()
    if (lock === undefined || lock.windowId !== this.options.baseContext.windowId) return
    try {
      fs.unlinkSync(this.options.lockPath)
    } catch {
      // The lock is already gone.
    }
  }
}
