import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as vscode from 'vscode'
import {
  QueueStore,
  TelemetryService,
  Transport,
  buildEndpoint,
  createFetchPost,
  defaultSharedHome,
  normalizeEndpoint,
  paramsFromContract,
  parseContract,
  resolveIdentity,
  sha256Hex,
  type FetchLike,
  type RowContext,
} from './ana'
import * as platform from './platform'
import type { Logger } from './log'

/** VS Code adapter: switch evaluation, identity and contract loading, focus tracking and uncaught-error observation. */
export class StudioTelemetry implements vscode.Disposable {
  private service: TelemetryService | undefined
  private engine: { pid: number; startedAt: number | undefined } | undefined
  private disposables: vscode.Disposable[] = []
  private monitor: ((error: unknown) => void) | undefined
  private disposed = false
  private readonly windowId = `win_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  private readonly extensionPath: string

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly logger: Logger,
  ) {
    this.extensionPath = context.extensionUri.fsPath
  }

  /** Called once after activation; this is the only place that creates the shared device id file. */
  start(): void {
    if (this.disposed || this.service !== undefined) return
    try {
      if (!vscode.env.isTelemetryEnabled) {
        this.logger.info('telemetry', '[tlm] disabled: host telemetry is off')
        return
      }
      if (!this.settingEnabled()) {
        this.logger.info('telemetry', '[tlm] disabled by settings')
        return
      }
      const endpoint = normalizeEndpoint(buildEndpoint())
      if (endpoint === undefined) {
        this.logger.info('telemetry', '[tlm] disabled: no endpoint in this build')
        return
      }
      const contract = this.loadContract()
      if (contract === undefined) {
        this.logger.warn('telemetry', '[tlm] disabled: telemetry contract is missing or invalid')
        return
      }
      const now = Date.now()
      const identity = resolveIdentity({
        sharedHomeDir: defaultSharedHome(),
        privateDir: this.privateDir(),
        now,
      })
      if (identity === undefined) {
        this.logger.warn('telemetry', '[tlm] disabled: no writable identity store')
        return
      }
      const params = paramsFromContract(contract)
      const transport = new Transport({
        endpoint,
        store: new QueueStore(this.queuePath(endpoint)),
        http: createFetchPost(globalThis.fetch as unknown as FetchLike),
        params,
        clock: () => Date.now(),
        random: Math.random,
        log: (message) => this.logger.debug('telemetry', message),
      })
      const baseContext: RowContext = {
        anonId: identity.anonId,
        deviceScope: identity.deviceScope,
        appVersion: appVersionOf(this.context),
        platform: platformTag(),
        host: 'vscode',
        windowId: this.windowId,
        hostVersion: vscode.version,
        osVersion: os.release(),
        osArch: archTag(),
        launcherHost: 'vscode',
        locale: vscode.env.language,
      }
      const service = new TelemetryService({
        contract,
        params,
        endpoint,
        baseContext,
        identity,
        transport,
        lockPath: path.join(this.privateDir(), 'heartbeat-lock.json'),
        clock: () => Date.now(),
        log: (message) => this.logger.debug('telemetry', message),
        initialFocused: vscode.window.state.focused,
      })
      this.service = service

      this.disposables.push(
        vscode.window.onDidChangeWindowState((state) => service.setWindowFocused(state.focused)),
        vscode.workspace.onDidChangeConfiguration((event) => {
          if (event.affectsConfiguration('dsh.telemetry.enabled')) this.onSwitchesChanged()
        }),
        vscode.env.onDidChangeTelemetryEnabled(() => this.onSwitchesChanged()),
      )
      this.monitor = (error: unknown): void => {
        try {
          this.service?.uncaughtError(error, 'extension_host', true)
        } catch {
          // The observer must never change crash semantics.
        }
      }
      process.on('uncaughtExceptionMonitor', this.monitor)

      service.start()
      // After a runtime re-enable the engine may already be running, so restore the known instance.
      if (this.engine !== undefined) service.setEngine(this.engine.pid, this.engine.startedAt)
      this.logger.info(
        'telemetry',
        `[tlm] enabled host=vscode scope=${identity.deviceScope} queue=${transport.size()}`,
      )
    } catch (error) {
      this.logger.warn(
        'telemetry',
        `[tlm] disabled after an internal error: ${error instanceof Error ? error.name : 'Error'}`,
      )
      this.stopInternal(false)
    }
  }

  onSwitchesChanged(): void {
    if (this.disposed) return
    if (!vscode.env.isTelemetryEnabled || !this.settingEnabled()) {
      this.stopInternal(true)
      return
    }
    if (this.service === undefined) this.start()
  }

  /** Shutdown path: emit the final periodic row and persist it without waiting for HTTP. */
  disposeSync(): void {
    if (this.disposed) return
    this.disposed = true
    this.detach()
    const service = this.service
    this.service = undefined
    service?.shutdownSync()
  }

  dispose(): void {
    this.disposeSync()
  }

  isRunning(): boolean {
    return this.service?.isRunning() === true
  }

  /** Engine env whitelist; it is empty while disabled, and spawnEngine strips inherited values. */
  env(): Record<string, string> {
    return this.service?.executionEnvironment() ?? {}
  }

  setEngine(pid: number, startedAt: number | undefined): void {
    this.engine = { pid, startedAt }
    this.service?.setEngine(pid, startedAt)
  }

  clearEngine(): void {
    this.engine = undefined
    this.service?.clearEngine()
  }

  engineStartedAtMs(): number | undefined {
    return this.service?.engineStartedAtMs()
  }

  engineRestarted(reason: string, restartMs: number, ok: boolean, failStage?: string): void {
    this.service?.engineRestarted(reason, restartMs, ok, failStage)
  }

  engineLost(reason: string, lostAfterMs?: number): void {
    this.service?.engineLost(reason, lostAfterMs)
  }

  engineStopped(cause: string, uptimeMs?: number): void {
    this.service?.engineStopped(cause, uptimeMs)
  }

  sessionCreated(rawSessionId: string, entry: string, withContext: boolean, contextCount?: number): void {
    this.service?.sessionCreated(rawSessionId, entry, withContext, contextCount)
  }

  contextAttached(rawSessionId: string, entry: string, count: number): void {
    this.service?.contextAttached(rawSessionId, entry, count)
  }

  uncaughtError(error: unknown, module: string, fatal = true): void {
    this.service?.uncaughtError(error, module, fatal)
  }

  lastPeriodicEnd(): number {
    return this.service?.lastPeriodicEnd() ?? 0
  }

  /** Queue length and drop count only, never any identifier. */
  diagnostics(): string {
    return this.service?.diagnostics() ?? 'off'
  }

  private settingEnabled(): boolean {
    return vscode.workspace.getConfiguration('dsh').get<boolean>('telemetry.enabled', true)
  }

  private loadContract() {
    try {
      const file = path.join(this.extensionPath, 'telemetry', 'contract.json')
      return parseContract(fs.readFileSync(file))
    } catch {
      return undefined
    }
  }

  private privateDir(): string {
    return path.join(this.context.globalStorageUri.fsPath, 'telemetry')
  }

  /** One queue per workspace window and endpoint; the file name carries hashes only, never paths or endpoints. */
  private queuePath(endpoint: string): string {
    return path.join(
      this.privateDir(),
      `queue-${workspaceKey()}-${sha256Hex(endpoint).slice(0, 16)}.json`,
    )
  }

  private stopInternal(clearQueue: boolean): void {
    this.detach()
    const service = this.service
    this.service = undefined
    service?.stop(clearQueue)
  }

  private detach(): void {
    if (this.monitor !== undefined) {
      process.off('uncaughtExceptionMonitor', this.monitor)
      this.monitor = undefined
    }
    for (const item of this.disposables.splice(0)) {
      try {
        item.dispose()
      } catch {
        // A listener may already be disposed during shutdown.
      }
    }
  }
}

function workspaceKey(): string {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
  const file = vscode.workspace.workspaceFile?.fsPath
  return sha256Hex(folder ?? file ?? 'no-workspace').slice(0, 16)
}

export function appVersionOf(context: vscode.ExtensionContext): string {
  const value = (context.extension.packageJSON as { version?: unknown } | undefined)?.version
  return typeof value === 'string' && value !== '' ? value : 'unknown'
}

export function platformTag(): string {
  return platform.platformTag()
}

function osTag(): string {
  return platform.currentFacts().os
}

function archTag(): string {
  return platform.archTag()
}
