import { randomUUID } from 'node:crypto'
import type { Contract } from './contract'
import { encode, hashSession, sanitizeStackDigest, wireValue, type RowContext } from './encode'
import type { Transport } from './transport'

export interface ControllerOptions {
  contract: Contract
  baseContext: RowContext
  transport: Transport
  clock?: () => number
  newEventId?: () => string
  log?: (message: string) => void
}

const IMPLICIT = new Set([
  'event',
  'event_id',
  'ts',
  'schema_version',
  'product',
  'anon_id',
  'app_version',
  'platform',
  'device_scope',
  'host',
  'window_id',
  'host_version',
  'os_version',
  'os_arch',
  'launcher_host',
  'engine_version',
  'engine_pid',
  'engine_started_at',
])

export class Controller {
  private enginePid: number | undefined
  private engineStartedAt: number | undefined
  private sessionIdHash: string | undefined
  private lastPeriodicEndMs = 0
  private readonly clock: () => number
  private readonly newEventId: () => string
  private readonly log: (message: string) => void

  constructor(private readonly options: ControllerOptions) {
    this.clock = options.clock ?? (() => Date.now())
    this.newEventId = options.newEventId ?? (() => `evt_${randomUUID().replace(/-/g, '')}`)
    this.log = options.log ?? (() => undefined)
  }

  setEngine(pid: number, startedAt: number | undefined): void {
    this.enginePid = Number.isInteger(pid) && pid > 0 ? pid : undefined
    this.engineStartedAt = typeof startedAt === 'number' && startedAt > 0 ? startedAt : undefined
  }

  clearEngine(): void {
    this.enginePid = undefined
    this.engineStartedAt = undefined
  }

  setSession(rawSessionId: string | null | undefined): void {
    this.sessionIdHash = hashSession(rawSessionId)
  }

  clearSession(): void {
    this.sessionIdHash = undefined
  }

  lastPeriodicEnd(): number {
    return this.lastPeriodicEndMs
  }

  appLaunch(launchMs: number, firstInstall: boolean, installAgeDays: number | undefined): void {
    const fields: Record<string, unknown> = {
      launch_type: 'cold',
      launch_ms: Math.max(0, launchMs),
      first_install: firstInstall ? '1' : '0',
    }
    if (installAgeDays !== undefined && installAgeDays >= 0) fields.install_age_days = installAgeDays
    this.emit('app_launch', fields)
  }

  periodic(periodStart: number, periodEnd: number, foregroundMs: number): void {
    const start = Math.max(0, periodStart)
    const end = Math.max(start, periodEnd)
    this.lastPeriodicEndMs = end
    const fields: Record<string, unknown> = {
      period_start: start,
      period_end: end,
      foreground_ms: Math.max(0, foregroundMs),
    }
    const locale = this.options.baseContext.locale
    if (typeof locale === 'string' && locale.trim() !== '') fields.locale = locale
    this.emit('periodic', fields)
  }

  heartbeat(windowCount: number, focusedCount: number, machineActive: boolean): void {
    this.emit('heartbeat', {
      window_count: Math.max(0, windowCount),
      focused_count: Math.max(0, focusedCount),
      machine_active: machineActive ? '1' : '0',
    })
  }

  sessionCreate(
    rawSessionId: string,
    entry: string,
    withContext: boolean,
    contextCount: number | undefined,
  ): void {
    const hash = hashSession(rawSessionId)
    if (hash === undefined) return
    const fields: Record<string, unknown> = {
      entry: this.enumValue('session_create', 'entry', entry),
      with_context: withContext ? '1' : '0',
      session_id: hash,
    }
    if (contextCount !== undefined && contextCount >= 0) fields.context_count = contextCount
    this.sessionIdHash = hash
    this.emit('session_create', fields)
  }

  contextAttach(rawSessionId: string, entry: string, count: number): void {
    const hash = hashSession(rawSessionId)
    if (hash === undefined) return
    this.sessionIdHash = hash
    this.emit('context_attach', {
      entry: this.enumValue('context_attach', 'entry', entry),
      attach_count: Math.max(0, count),
      session_id: hash,
    })
  }

  engineRestart(reason: string, restartMs: number, ok: boolean, failStage: string | undefined): void {
    const fields: Record<string, unknown> = {
      restart_reason: this.enumValue('engine_restart', 'restart_reason', reason),
      restart_ms: Math.max(0, restartMs),
      restart_ok: ok ? '1' : '0',
    }
    if (!ok && failStage !== undefined) {
      fields.fail_stage = this.enumValue('engine_restart', 'fail_stage', failStage)
    }
    this.emit('engine_restart', fields)
  }

  engineLost(reason: string, lostAfterMs: number, rawSessionId: string | null | undefined): void {
    const fields: Record<string, unknown> = {
      lost_reason: this.enumValue('engine_lost', 'lost_reason', reason),
      lost_after_ms: Math.max(0, lostAfterMs),
    }
    const hash = hashSession(rawSessionId)
    if (hash !== undefined) fields.session_id = hash
    this.emit('engine_lost', fields)
  }

  engineStop(cause: string, uptimeMs: number, openSessions: number | undefined): void {
    const fields: Record<string, unknown> = {
      stop_cause: this.enumValue('engine_stop', 'stop_cause', cause),
      uptime_ms: Math.max(0, uptimeMs),
    }
    if (openSessions !== undefined && openSessions >= 0) fields.open_sessions = openSessions
    this.emit('engine_stop', fields)
  }

  uncaughtError(typeName: string, module: string, fatal: boolean, digest: string | undefined): void {
    const fields: Record<string, unknown> = {
      error_type: typeName.trim().slice(0, 120) === '' ? 'unknown' : typeName.trim().slice(0, 120),
      error_module: this.enumValue('uncaught_error', 'error_module', module),
      fatal: fatal ? '1' : '0',
    }
    const safe = sanitizeStackDigest(digest)
    if (safe !== undefined) fields.stack_digest = safe
    this.emit('uncaught_error', fields)
  }

  private emit(event: string, fields: Record<string, unknown>): void {
    try {
      const spec = this.options.contract.events[event]
      if (spec === undefined) return
      const context: RowContext = {
        ...this.options.baseContext,
        enginePid: this.enginePid ?? this.options.baseContext.enginePid,
        engineStartedAt: this.engineStartedAt ?? this.options.baseContext.engineStartedAt,
      }
      const merged = this.mergeSession(fields, spec)
      const missing = spec.required.filter(
        (name) => !IMPLICIT.has(name) && wireValue(merged[name]) === undefined,
      )
      if (missing.length > 0) {
        this.log(`telemetry: dropped a ${event} row missing ${missing.join(',')}`)
        return
      }
      const line = encode(this.options.contract, context, event, this.clock(), this.newEventId(), merged)
      this.options.transport.enqueue(line)
    } catch (error) {
      this.log(`telemetry: dropped a ${event} row: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private mergeSession(
    fields: Record<string, unknown>,
    spec: { required: string[]; optional: string[] },
  ): Record<string, unknown> {
    if ('session_id' in fields) return fields
    if (this.sessionIdHash === undefined) return fields
    const needsSession = spec.required.includes('session_id') || spec.optional.includes('session_id')
    if (!needsSession) return fields
    return { ...fields, session_id: this.sessionIdHash }
  }

  private enumValue(event: string, field: string, value: string): string {
    const allowed = this.options.contract.events[event]?.enums[field]
    if (allowed === undefined || allowed.length === 0) return value
    return allowed.includes(value) ? value : 'other'
  }
}
