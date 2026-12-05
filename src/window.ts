import { execFileSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as vscode from 'vscode'
import { HostBridge } from './bridge'
import * as engine from './engine'
import { registerHandlers } from './handlers'
import type { Logger } from './log'
import { removeOverlay, writeOverlay } from './overlay'
import { PanelController } from './panel'
import { clipboardImageSupported } from './pasteboard'
import * as platform from './platform'
import { startProxy, type ProxyHandle } from './proxy'
import * as record from './record'
import * as recordWatch from './record-watch'
import { SetupPanel } from './setup'
import { StatusBar } from './status'
import { StudioTelemetry } from './telemetry'

type Phase = 'idle' | 'starting' | 'ready' | 'failed' | 'stopping'

interface ReferenceTarget {
  readonly kind: 'file' | 'range' | 'folder'
  readonly path: string
  readonly startLine?: number
  readonly startColumn?: number
  readonly endLine?: number
  readonly endColumn?: number
}

/** One instance per window; constructed only in trusted workspaces. */
export class StudioWindow implements vscode.Disposable {
  private readonly panel: PanelController
  private readonly statusBar: StatusBar
  private readonly telemetry: StudioTelemetry
  private setup: SetupPanel | undefined
  private prereq: engine.Prereq
  private readonly home: string
  private phase: Phase = 'idle'
  private startPromise: Promise<void> | undefined
  private controller: AbortController | undefined
  private engineHandle: engine.EngineHandle | undefined
  private proxy: ProxyHandle | undefined
  private bridge: HostBridge | undefined
  private frameUrl: string | undefined
  private patchFile: string | undefined
  private heartbeatWorkspace: string | undefined
  private heartbeatTimer: NodeJS.Timeout | undefined
  private watchTimer: NodeJS.Timeout | undefined
  private watchSuspectSince: number | undefined
  private watchBusy = false
  private pendingPid: number | undefined
  private lockHeld = false
  private reloadSeq = 1
  private appliedContext: string | undefined
  private attached = false
  private disposed = false
  private disposing = false
  private readonly nonce = crypto.randomUUID()

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly logger: Logger,
  ) {
    this.home = engine.resolveHome()
    this.prereq = engine.checkPrerequisites()
    this.panel = new PanelController(context.extensionUri, logger, {
      onShellReady: () => {
        this.renderStatus()
      },
      onFrameLoaded: () => {
        void this.onFrameLoaded()
      },
      onPageMessage: (message) => {
        this.bridge?.handlePageMessage(message)
        void this.syncContext()
        this.renderStatus()
      },
      onAction: (action) => {
        if (action === 'start') void this.open()
        if (action === 'reload') void this.reload()
        if (action === 'browser') void this.openInBrowser()
        if (action === 'restart') void this.restart()
        if (action === 'stop') void this.stop()
        if (action === 'logs') this.showLogs()
      },
      onPaste: (text, images) => {
        this.bridge?.notify('clipboard.paste', { text, images })
      },
      onDispose: () => this.handlePanelDispose(),
    })
    this.statusBar = new StatusBar()
    this.telemetry = new StudioTelemetry(context, logger)
    this.telemetry.start()
    this.renderStatus()
  }

  get workspaceRoot(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
  }

  async open(): Promise<void> {
    if (this.disposed || this.disposing) return
    if (vscode.env.remoteName !== undefined) {
      void vscode.window.showWarningMessage('DSH 暂不支持远程窗口，请在本地窗口打开。')
      return
    }
    const root = this.workspaceRoot
    if (root === undefined) {
      void vscode.window.showWarningMessage('dsh-studio-for-vscode: 请先打开一个文件夹。')
      return
    }
    if (this.setup?.isOpen === true) {
      this.setup.show(this.prereq)
      if (this.prereq.kind !== 'ready') return
      this.setup.dispose()
      this.setup = undefined
    }
    if (this.panel.isOpen) {
      this.panel.reveal(false)
      if (this.phase === 'ready') return
    }

    engine.clearDiscoveryCache()
    this.prereq = engine.checkPrerequisites()
    this.renderStatus()
    if (this.prereq.kind !== 'ready') {
      if (this.prereq.error !== undefined) this.logger.warn('env', `[env] 前置检查失败：${this.prereq.error}`)
      if (this.prereq.tried !== undefined && this.prereq.tried.length > 0) {
        this.logger.info('env', `[env] 已尝试 ${this.prereq.tried.length} 个候选路径：\n${this.prereq.tried.join('\n')}`)
      }
      this.showSetup(this.prereq)
      return
    }
    this.setup?.dispose()
    this.setup = undefined
    this.panel.show()
    await this.start(this.prereq)
  }

  async stop(
    force = false,
    cause: 'manual' | 'host_quit' | 'last_window' | 'crash' | 'other' | 'restart' = 'manual',
  ): Promise<void> {
    if (this.phase === 'stopping') return
    if (this.phase === 'idle' && this.startPromise === undefined) {
      await this.cleanup()
      this.telemetry.clearEngine()
      return
    }
    this.logger.info('boot', '[boot] stop 1/5 取消所有等待')
    this.setPhase('stopping')
    this.panel.setProgress('正在停止 DSH 引擎…')
    this.controller?.abort()
    await this.startPromise?.catch(() => undefined)

    this.logger.info('boot', '[boot] stop 2/5 关闭桥与代理')
    this.bridge?.close()
    this.bridge = undefined
    await this.proxy?.close()
    this.proxy = undefined
    this.stopHeartbeat()

    const workspace = this.heartbeatWorkspace
    if (workspace !== undefined) {
      record.removeHeartbeat(this.home, workspace)
      this.heartbeatWorkspace = undefined
    }
    const handle = this.engineHandle
    this.engineHandle = undefined
    if (handle !== undefined) {
      this.logger.info('boot', `[boot] stop 3/5 回收引擎 pid=${handle.pid}`)
      const killing = force || record.isLastWindow(this.home, workspace ?? '')
      if (killing) {
        // Enqueue the telemetry record before killing; the shutdown path cannot wait on HTTP.
        if (cause !== 'restart') this.telemetry.engineStopped(cause)
        await handle.kill()
        record.removeRecordIfOurs(this.home, handle.pid)
      } else {
        this.logger.info('share', '还有其他窗口存活，保留引擎')
      }
    }
    this.telemetry.clearEngine()
    this.logger.info('boot', '[boot] stop 4/5 清理覆盖层与上下文')
    removeOverlay(this.patchFile)
    this.patchFile = undefined
    await this.syncContext()
    this.setPhase('idle')
    this.logger.info('boot', '[boot] stop 5/5 已回到 idle')
    this.panel.setProgress('引擎已停止，点“重新载入”重新启动')
    this.renderStatus()
  }

  async restart(): Promise<void> {
    if (this.phase === 'ready' && this.workspaceRoot !== undefined) {
      const shared = !record.isLastWindow(this.home, this.workspaceRoot)
      if (shared) {
        const choice = await vscode.window.showWarningMessage(
          '其他窗口正在共享这个 DSH 引擎，重启会让它们断开。',
          { modal: true },
          '重启',
          '取消',
        )
        if (choice !== '重启') return
      }
    }
    this.logger.info('boot', '[boot] 重启引擎（强制回收）')
    const startedAt = Date.now()
    const recovering = this.phase === 'failed'
    await this.stop(true, 'restart')
    await this.open()
    const ok = this.phase === 'ready'
    this.telemetry.engineRestarted(
      recovering ? 'crash_recovery' : 'manual',
      Date.now() - startedAt,
      ok,
      ok ? undefined : 'ready',
    )
  }

  showLogs(): void {
    this.logger.show(false)
  }

  async doctor(): Promise<void> {
    const report = engine.checkPrerequisites()
    const pluginRoot = path.join(this.context.extensionUri.fsPath, 'plugins', 'dsh-studio-for-vscode-page')
    const current = record.readRecord(this.home)
    const beats = record.readHeartbeats(this.home)
    const lines = [
      `platform   ${platform.platformTag()} (node runtime: ${process.version}${platform.isWsl() ? ', wsl' : ''})`,
      `node       ${report.node === undefined ? 'not found' : `${report.node.path} ${report.node.version} (source: ${report.node.source})`}`,
      `engine     ${report.engine === undefined ? 'not found' : `${report.engine.entry} ${report.engine.version} (source: ${report.engine.source})`}`,
      `home       ${this.home} (writable: ${record.homeWritable(this.home) ? 'yes' : 'no'})`,
      `workspace  ${this.workspaceRoot ?? '-'}`,
      `record     ${current === null ? 'none' : `pid ${current.pid} alive, port ${current.port}, started ${Math.round((Date.now() - current.startedAt) / 1000)}s ago`}`,
      `heartbeat  ${beats === null ? 'unreadable' : `${beats.length} windows`}`,
      `engine-pid ${this.engineHandle?.pid ?? this.pendingPid ?? '-'}`,
      `proxy      ${this.proxy === undefined ? 'not started' : `127.0.0.1:${this.proxy.port}`}`,
      `plugin     ${pluginRoot} (exists: ${existsDirectory(pluginRoot) ? 'yes' : 'no'})`,
      `bridge     ${this.bridge?.state() ?? 'idle'}`,
      `page       ${this.bridge?.state() === 'open' ? 'connected' : 'not connected'}`,
      `telemetry  ${this.telemetry.diagnostics()}`,
      ...(report.error === undefined ? [] : [`error      ${report.error}`]),
    ]
    this.logger.show(true)
    for (const line of lines) this.logger.info('env', line)
    void vscode.window.showInformationMessage('dsh-studio-for-vscode: 环境诊断已写入「dsh-studio-for-vscode」输出通道。')
  }

  async reload(): Promise<void> {
    if (this.phase === 'idle' || this.phase === 'failed') {
      await this.open()
      return
    }
    if (this.phase !== 'ready' || this.proxy === undefined) return

    const controller = new AbortController()
    const attached = await this.tryAttach(this.home, controller.signal).catch(() => null)
    if (attached === null || this.engineHandle === undefined || attached.handle.pid !== this.engineHandle.pid) {
      this.logger.info('share', '记录里的引擎已变化，重新接管')
      await this.stop(false, 'restart')
      await this.open()
      return
    }

    this.reloadSeq += 1
    this.frameUrl = `${this.proxy.url}?r=${this.reloadSeq}`
    this.panel.setFrameUrl(this.frameUrl)
    this.logger.info('panel', `重新载入 iframe（r=${this.reloadSeq}）`)
  }

  /** Opens the local proxy URL, never the raw engine URL, which only returns 401 to a browser. */
  async openInBrowser(): Promise<void> {
    const proxy = this.proxy
    if (this.phase !== 'ready' || proxy === undefined) {
      void vscode.window.showWarningMessage('dsh-studio-for-vscode: 面板还没就绪。先打开面板，再在浏览器里打开。')
      return
    }
    this.logger.info('panel', `在系统浏览器打开代理地址 127.0.0.1:${proxy.port}`)
    await vscode.env.openExternal(vscode.Uri.parse(proxy.url))
  }

  async addReference(args: readonly unknown[], toNewSession: boolean): Promise<void> {
    const bridge = this.bridge
    if (bridge === undefined || bridge.state() !== 'open') {
      void vscode.window.showWarningMessage('dsh-studio-for-vscode: 页面尚未连接，请先打开面板。')
      return
    }
    if (!bridge.pageSupports('reference.insert')) {
      void vscode.window.showWarningMessage('dsh-studio-for-vscode: 页面没有声明引用能力，请重载面板后再试。')
      return
    }
    const targets = this.targetsOf(args)
    if (targets.length === 0) {
      void vscode.window.showWarningMessage('dsh-studio-for-vscode: 没有可加入引用的文件。')
      return
    }
    this.logger.info('page', `加入引用 toNewSession=${toNewSession} targets=${JSON.stringify(targets)}`)
    try {
      let sessionId: string | null = null
      if (!toNewSession) {
        const current = await bridge.request<{ sessionId: string | null }>('session.current')
        sessionId = current.sessionId
      }
      let created = false
      if (sessionId === null) {
        const result = await bridge.request<{ sessionId: string }>(
          'session.create',
          { projectPath: this.workspaceRoot },
          15_000,
        )
        sessionId = result.sessionId
        created = true
      }
      const receipt = await bridge.request<{ added: number; skipped: number }>(
        'reference.insert',
        { sessionId, targets },
        15_000,
      )
      this.logger.info('page', `引用结果 added=${receipt.added} skipped=${receipt.skipped} session=${sessionId} created=${created}`)
      const entry = this.entryOf(args)
      if (created) {
        this.telemetry.sessionCreated(sessionId, entry, targets.length > 0, targets.length)
      } else if (receipt.added > 0) {
        this.telemetry.contextAttached(sessionId, entry, receipt.added)
      }
      if (created) {
        await bridge.request('session.select', { sessionId }, 15_000)
      }
      this.panel.reveal(false)
      const suffix = created ? '（已新建会话）' : ''
      void vscode.window.showInformationMessage(`dsh-studio-for-vscode: 已加入 ${receipt.added} 个引用${suffix}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.logger.warn('page', `加入引用失败：${message}`)
      void vscode.window.showErrorMessage(`dsh-studio-for-vscode: 加入引用失败：${message}`)
    }
  }

  private entryOf(args: readonly unknown[]): string {
    if (args.length === 0) return 'command_palette'
    const editor = vscode.window.activeTextEditor
    if (editor === undefined) return 'explorer_context_menu'
    const facts = platform.currentFacts()
    const editorPath = platform.toProtocolPath(editor.document.uri.fsPath, facts)
    const hit = this.targetsOf(args).some((target) => platform.samePath(target.path, editorPath, facts))
    return hit ? 'editor_context_menu' : 'explorer_context_menu'
  }

  private targetsOf(args: readonly unknown[]): ReferenceTarget[] {
    const uris: vscode.Uri[] = []
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item)
        return
      }
      const uri = asUri(value)
      if (uri !== undefined) uris.push(uri)
    }
    for (const arg of args) visit(arg)

    const editor = vscode.window.activeTextEditor
    if (uris.length === 0 && editor !== undefined) uris.push(editor.document.uri)

    // The page model accepts protocol paths only; Windows drive paths are converted first.
    const facts = platform.currentFacts()
    const targets: ReferenceTarget[] = []
    const seen = new Set<string>()
    for (const uri of uris) {
      if (uri.scheme !== 'file') continue
      const native = uri.fsPath
      let isDirectory = false
      try {
        isDirectory = fs.statSync(native).isDirectory()
      } catch {
        isDirectory = false
      }
      const protocol = platform.toProtocolPath(native, facts)
      const selection =
        editor !== undefined && editor.document.uri.toString() === uri.toString() ? editor.selection : undefined
      if (selection !== undefined && !selection.isEmpty) {
        const startLine = selection.start.line + 1
        const endLine = selection.end.line + 1
        const key = `range|${protocol}|${startLine}-${endLine}`
        if (seen.has(key)) continue
        seen.add(key)
        targets.push({
          kind: 'range',
          path: protocol,
          startLine,
          startColumn: selection.start.character + 1,
          endLine,
          endColumn: selection.end.character + 1,
        })
        continue
      }
      const path = isDirectory ? ensureFolderProtocol(protocol) : protocol
      const key = `${isDirectory ? 'folder' : 'file'}|${path}`
      if (seen.has(key)) continue
      seen.add(key)
      targets.push(isDirectory ? { kind: 'folder', path } : { kind: 'file', path })
    }
    return targets
  }

  /** Shutdown must be synchronous; VS Code cuts off async deactivate, so only IO and SIGTERM. */
  disposeSync(): void {
    if (this.disposed) return
    this.disposing = true
    this.disposed = true
    this.controller?.abort()
    this.stopHeartbeat()
    this.stopRecordWatch()

    const workspace = this.heartbeatWorkspace
    if (workspace !== undefined) {
      record.removeHeartbeat(this.home, workspace)
      this.heartbeatWorkspace = undefined
    }
    if (this.lockHeld) {
      record.releaseLock(this.home)
      this.lockHeld = false
    }
    removeOverlay(this.patchFile)
    this.patchFile = undefined

    const handle = this.engineHandle
    const pending = this.pendingPid
    this.engineHandle = undefined
    this.pendingPid = undefined
    if (workspace === undefined || record.isLastWindow(this.home, workspace)) {
      if (handle !== undefined) {
        this.telemetry.engineStopped('host_quit')
        killPidSync(handle.pid)
        record.removeRecordIfOurs(this.home, handle.pid)
      } else if (pending !== undefined) {
        killPidSync(pending)
      }
    } else if (handle !== undefined && platform.isWindows(platform.currentFacts())) {
      // On Windows the engine dies with this process, so drop the record to avoid a ghost engine.
      this.logger.warn(
        'boot',
        '[boot] 本窗口是引擎 owner；Windows 上引擎随本进程退出，删除 engine.json 以免另一个宿主看到幽灵引擎',
      )
      record.removeRecordIfOurs(this.home, handle.pid)
    }
    this.telemetry.disposeSync()
  }

  async dispose(): Promise<void> {
    if (this.disposed || this.disposing) return
    this.disposing = true
    await this.stop(false, 'host_quit').catch(() => undefined)
    this.setup?.dispose()
    this.setup = undefined
    this.statusBar.dispose()
    this.panel.dispose()
    await this.syncContext()
    this.telemetry.dispose()
    this.disposed = true
  }

  private showSetup(report: engine.Prereq): void {
    if (this.setup === undefined) {
      this.setup = new SetupPanel(this.context.extensionUri, this.logger, {
        onStart: (next) => {
          this.setup?.dispose()
          this.setup = undefined
          this.panel.show()
          void this.start(next)
        },
        onReport: (next) => {
          this.prereq = next
          this.renderStatus()
        },
        onDispose: () => {
          this.setup = undefined
          this.renderStatus()
        },
      })
    }
    this.setup.show(report)
  }

  private async start(report: engine.Prereq): Promise<void> {
    if (report.kind !== 'ready' || report.node === undefined || report.engine === undefined) {
      throw new engine.EngineError('E_ENGINE_MISSING', '前置尚未就绪')
    }
    if (this.phase === 'stopping') return
    if (this.startPromise !== undefined) return this.startPromise
    if (this.phase === 'ready' && this.frameUrl !== undefined) {
      if (this.bridge === undefined && this.engineHandle !== undefined) {
        this.bridge = this.createBridge(this.engineHandle.version)
      }
      this.panel.setFrameUrl(this.frameUrl)
      return
    }
    this.startPromise = this.doStart(report).finally(() => {
      this.startPromise = undefined
    })
    return this.startPromise
  }

  private async doStart(report: engine.Prereq): Promise<void> {
    const node = report.node
    const engineInfo = report.engine
    const root = this.workspaceRoot
    if (node === undefined || engineInfo === undefined || root === undefined) return

    const controller = new AbortController()
    this.controller = controller
    const signal = controller.signal
    this.attached = false
    this.setPhase('starting')
    this.panel.setProgress('正在检查引擎…')
    this.logger.info(
      'env',
      `[env] platform=${platform.platformTag()} wsl=${platform.isWsl() ? 'yes' : 'no'} node=${node.path} engine=${engineInfo.entry} home=${this.home}`,
    )
    this.logger.info('env', `[env] node=${node.path} (${node.version}) source=${node.source}`)
    this.logger.info('env', `[env] engine=${engineInfo.entry} version=${engineInfo.version} source=${engineInfo.source}`)
    this.logger.info('env', `[env] home=${this.home} cwd=${root}`)

    let handle: engine.EngineHandle | undefined
    let cookie = ''
    let spawned = false
    let proxy: ProxyHandle | undefined
    let bridge: HostBridge | undefined

    try {
      record.ensureHome(this.home, this.logger)

      let attached = await this.tryAttach(this.home, signal)
      if (attached === null) {
        await record.acquireLock(this.home, signal)
        this.lockHeld = true
        try {
          attached = await this.tryAttach(this.home, signal)
          if (attached === null) {
            const overlay = writeOverlay(
              this.context.extensionUri.fsPath,
              this.logger,
              this.telemetry.isRunning(),
            )
            this.patchFile = overlay.file
            this.panel.setProgress('正在启动 DSH 引擎…')
            handle = await engine.spawnEngine({
              node,
              engine: engineInfo,
              home: this.home,
              cwd: root,
              patchFile: overlay.file,
              signal,
              logger: this.logger,
              extraEnv: this.telemetry.env(),
              onSpawn: (pid) => {
                this.pendingPid = pid
              },
            })
            spawned = true
            record.writeRecord(
              this.home,
              {
                pid: handle.pid,
                port: handle.port,
                tokenUrl: handle.tokenUrl,
                version: handle.version,
                cliEntry: handle.cliEntry,
                home: this.home,
                startedAt: Date.now(),
                host: 'vscode',
              },
              this.logger,
            )
          }
        } finally {
          record.releaseLock(this.home)
          this.lockHeld = false
        }
      }

      if (attached !== null) {
        handle = attached.handle
        cookie = attached.cookie
        this.attached = true
      }
      if (handle === undefined) throw new engine.EngineError('E_START_EXIT', '没有拿到引擎')
      if (cookie === '') {
        this.panel.setProgress('正在换取凭据…')
        this.logger.info('boot', '[boot 5/8] 换取 cookie')
        cookie = await engine.exchangeCookie(handle.tokenUrl, signal)
      }

      this.panel.setProgress('正在启动本地代理…')
      this.logger.info('boot', '[boot 6/8] 启动代理')
      proxy = await startProxy(
        {
          upstreamOrigin: handle.origin,
          cookie,
          nonce: this.nonce,
          logger: this.logger,
          clientFile: path.join(
            this.context.extensionUri.fsPath,
            'plugins',
            'dsh-studio-for-vscode-page',
            'lib',
            'client.js',
          ),
          clientRev: String(this.context.extension.packageJSON.version ?? '0'),
          ...(this.workspaceRoot === undefined ? {} : { projectPath: this.workspaceRoot }),
        },
        signal,
      )

      this.engineHandle = handle
      this.pendingPid = undefined
      const engineRecord = record.readRecord(this.home)
      if (engineRecord !== null && engineRecord.pid === handle.pid && engineRecord.startedAt > 0) {
        this.telemetry.setEngine(handle.pid, engineRecord.startedAt)
      } else {
        this.telemetry.setEngine(handle.pid, undefined)
      }
      this.heartbeatWorkspace = root
      record.writeHeartbeat(this.home, root, this.logger)
      this.startHeartbeat(root)

      bridge = this.createBridge(handle.version)
      this.bridge = bridge
      this.proxy = proxy
      this.frameUrl = `${proxy.url}?r=${this.reloadSeq}`
      this.setPhase('ready')
      this.panel.setFrameUrl(this.frameUrl)
      this.logger.info('boot', `[boot 7/8] ready pid=${handle.pid} port=${handle.port}`)

      if (spawned) {
        void handle.exited.then(({ code, signal: exitSignal }) => {
          if (this.disposed || this.phase !== 'ready' || this.engineHandle !== handle) return
          this.logger.error('boot', `[boot] 引擎退出 code=${code ?? 'null'} signal=${exitSignal ?? 'null'}`)
          this.telemetry.engineLost('stream_closed')
          this.setPhase('failed')
          this.panel.setProgress('引擎已退出，点「重启引擎」重启。')
          void this.syncContext()
          this.renderStatus()
        })
      }
      this.renderStatus()
    } catch (error) {
      const aborted = isAbort(error)
      if (!aborted && !this.disposed && this.phase !== 'stopping') {
        const message = error instanceof Error ? error.message : String(error)
        const detail = error instanceof engine.EngineError ? error.detail : undefined
        this.logger.error('boot', `[boot] 启动失败：${message}`)
        if (detail !== undefined && detail !== '') this.logger.error('boot', `[boot] 引擎尾部输出：\n${detail}`)
        this.setPhase('failed')
        this.panel.setProgress(`启动失败：${message}`)
        void vscode.window.showErrorMessage(`DSH 启动失败：${message}`, '显示日志').then((action) => {
          if (action === '显示日志') this.logger.show(false)
        })
      } else {
        this.logger.info('boot', '[boot] 启动已取消')
      }
      if (spawned && handle !== undefined) {
        await handle.kill()
        record.removeRecordIfOurs(this.home, handle.pid)
      }
      await proxy?.close()
      if (this.proxy === proxy) this.proxy = undefined
      bridge?.close()
      if (this.bridge === bridge) this.bridge = undefined
      this.stopHeartbeat()
      const workspace = this.heartbeatWorkspace
      if (workspace !== undefined) {
        record.removeHeartbeat(this.home, workspace)
        this.heartbeatWorkspace = undefined
      }
      removeOverlay(this.patchFile)
      this.patchFile = undefined
      this.engineHandle = undefined
      this.telemetry.clearEngine()
      await this.syncContext()
      if (this.phase === 'stopping') this.setPhase('idle')
      this.renderStatus()
    }
  }

  private async tryAttach(
    home: string,
    signal: AbortSignal,
  ): Promise<{ handle: engine.EngineHandle; cookie: string } | null> {
    const found = record.readRecord(home)
    if (found === null) return null
    if (!record.isPidAlive(found.pid)) {
      this.logger.debug('share', `记录 pid ${found.pid} 不存活，视为陈旧`)
      return null
    }
    if (!(await engine.canConnect(found.port, signal))) {
      this.logger.debug('share', `记录端口 ${found.port} 连不上，视为陈旧`)
      return null
    }
    if (found.version !== 'unknown' && !engine.inTestedRange(found.version)) {
      throw new engine.EngineError(
        'E_ENGINE_UNSUPPORTED',
        `正在运行的 DSH ${found.version} 不在支持范围 ${engine.TESTED_ENGINE_RANGE} 内；请停止该引擎或升级插件后重试。`,
      )
    }
    if (found.version === 'unknown') {
      this.logger.warn('share', '接管记录没有版本号，按旧版记录处理')
    }
    try {
      const cookie = await engine.exchangeCookie(found.tokenUrl, signal)
      if (!(await engine.probePage(found.port, cookie, signal))) {
        this.logger.warn('share', '换到了 cookie，但页面不是 2xx HTML；拒绝接管')
        return null
      }
      this.logger.info('share', `[share] 接管已有引擎 pid=${found.pid} port=${found.port}`)
      return { handle: engine.attachHandle(found, this.logger), cookie }
    } catch (error) {
      this.logger.debug('share', `接管失败：${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  private async onFrameLoaded(): Promise<void> {
    const bridge = this.bridge
    if (bridge === undefined) return
    const state = await bridge.waitForHello(5_000)
    await this.syncContext()
    if (state === 'open') {
    } else {
    }
    this.renderStatus()
  }

  private createBridge(version: string): HostBridge {
    const bridge = new HostBridge(
      (message) => this.panel.postPage(message),
      this.nonce,
      this.logger,
      () => ({ name: 'DSH', version }),
      this.workspaceRoot,
    )
    if (clipboardImageSupported()) bridge.addCapability('clipboard.image')
    // WSLg cannot carry images through native paste, so the page uses the host clipboard.
    if (platform.isWsl()) bridge.addCapability('clipboard.hostPaste')
    registerHandlers(bridge, this.logger)
    bridge.onEvent('clipboard.pasteFailed', (payload) => {
      this.logger.warn('page', `粘贴失败：${JSON.stringify(payload)}`)
      const value = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
      if (value.reason === 'empty') {
        void vscode.window.showInformationMessage('dsh-studio-for-vscode: 剪贴板里没有可粘贴的文字或图片。')
        return
      }
      void vscode.window.showWarningMessage('dsh-studio-for-vscode: 粘贴没有成功，请检查剪贴板权限。')
    })
    return bridge
  }

  private handlePanelDispose(): void {
    this.bridge?.close()
    this.bridge = undefined
    void this.syncContext()
    this.renderStatus()
  }

  private async syncContext(): Promise<void> {
    const bridge = this.bridge
    const interactive = bridge?.state() === 'open'
    const canReference =
      interactive && bridge !== undefined && bridge.pageSupports('session.current') && bridge.pageSupports('reference.insert')
    const canCreate =
      interactive && bridge !== undefined && bridge.pageSupports('session.create') && bridge.pageSupports('session.select')
    const key = `${interactive}|${canReference}|${canCreate}`
    if (key === this.appliedContext) return
    this.appliedContext = key
    await vscode.commands.executeCommand('setContext', 'dsh.interactive', interactive)
    await vscode.commands.executeCommand('setContext', 'dsh.canReference', canReference)
    await vscode.commands.executeCommand('setContext', 'dsh.canCreate', canCreate)
    this.logger.info('page', `context interactive=${interactive} canReference=${canReference} canCreate=${canCreate}`)
  }

  private startHeartbeat(workspace: string): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      try {
        record.writeHeartbeat(this.home, workspace, this.logger)
      } catch (error) {
        this.logger.warn('share', `心跳写入失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }, 5_000)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
  }

  private startRecordWatch(): void {
    this.stopRecordWatch()
    this.watchTimer = setInterval(() => {
      void this.checkSharedRecord()
    }, recordWatch.WATCH_INTERVAL_MS)
  }

  private stopRecordWatch(): void {
    if (this.watchTimer !== undefined) {
      clearInterval(this.watchTimer)
      this.watchTimer = undefined
    }
    this.watchSuspectSince = undefined
  }

  private async checkSharedRecord(): Promise<void> {
    if (this.disposed || this.disposing || this.watchBusy) return
    const handle = this.engineHandle
    if (this.phase !== 'ready' || handle === undefined) return
    const signal = this.controller?.signal
    if (signal === undefined || signal.aborted) return
    this.watchBusy = true
    try {
      const found = record.readRecord(this.home)
      const current = { pid: handle.pid, port: handle.port }
      const same = found !== null && found.pid === current.pid && found.port === current.port
      let recordReady = false
      let currentAlive = false
      if (!same) {
        if (found !== null && found.pid !== current.pid) {
          recordReady = record.isPidAlive(found.pid) && (await engine.canConnect(found.port, signal))
        }
        if (!recordReady) {
          currentAlive = record.isPidAlive(current.pid) && (await engine.canConnect(current.port, signal))
        }
      }
      const decision = recordWatch.decideWatch({
        record: found,
        current,
        recordReady,
        currentAlive,
        suspectSince: this.watchSuspectSince,
        now: Date.now(),
      })
      this.watchSuspectSince = decision.suspectSince
      if (decision.action === 'follow') {
        this.logger.info(
          'share',
          `记录里的引擎已变化 pid=${found?.pid ?? '?'} port=${found?.port ?? '?'}，自动重新接管`,
        )
        await this.reload()
      } else if (decision.action === 'fail') {
        this.failShared()
      }
    } catch (error) {
      if (!isAbort(error)) {
        this.logger.debug('share', `看门狗检查失败：${error instanceof Error ? error.message : String(error)}`)
      }
    } finally {
      this.watchBusy = false
    }
  }

  private failShared(): void {
    if (this.disposed || this.phase !== 'ready') return
    this.logger.warn('share', '引擎记录持续失效，进入失败状态')
    this.telemetry.engineLost('port_unreachable')
    this.setPhase('failed')
    this.panel.setProgress('DSH 引擎已断开，点「重启引擎」恢复。')
    void vscode.window.showWarningMessage('dsh-studio-for-vscode: DSH 引擎已断开。', '重启引擎').then((action) => {
      if (action === '重启引擎') void this.restart()
    })
  }

  private async cleanup(): Promise<void> {
    this.bridge?.close()
    this.bridge = undefined
    await this.proxy?.close()
    this.proxy = undefined
    this.stopHeartbeat()
    this.logger.info('boot', '[boot] stop 4/5 清理覆盖层与上下文')
    removeOverlay(this.patchFile)
    this.patchFile = undefined
    await this.syncContext()
    this.setPhase('idle')
    this.logger.info('boot', '[boot] stop 5/5 已回到 idle')
    this.renderStatus()
  }

  private setPhase(phase: Phase): void {
    this.phase = phase
    if (phase === 'ready') this.startRecordWatch()
    else this.stopRecordWatch()
    this.renderStatus()
  }

  private renderStatus(): void {
    const bridgeState = this.bridge?.state() ?? 'idle'
    const shared = this.attached
    const missing = this.prereq.kind !== 'ready'
    const unresponsive = bridgeState === 'unavailable'

    if (missing && (this.phase === 'idle' || this.phase === 'failed')) {
      this.panel.setStatus('待配置', 'warn', 'idle')
    } else {
      const label =
        this.phase === 'ready'
          ? `运行中${shared ? ' · 共享' : ''}${unresponsive ? ' · 未响应' : ''}`
          : this.phase === 'starting'
            ? '启动中'
            : this.phase === 'stopping'
              ? '停止中'
              : this.phase === 'failed'
                ? '失败'
                : '已停止'
      const tone: 'ok' | 'warn' | 'error' | 'idle' =
        this.phase === 'ready'
          ? unresponsive
            ? 'warn'
            : 'ok'
          : this.phase === 'failed'
            ? 'error'
            : this.phase === 'starting' || this.phase === 'stopping'
              ? 'warn'
              : 'idle'
      this.panel.setStatus(label, tone, this.phase)
    }

    let text: string
    if (missing && (this.phase === 'idle' || this.phase === 'failed')) {
      const what =
        this.prereq.kind === 'node-missing'
          ? '未找到 Node'
          : this.prereq.kind === 'node-too-old'
            ? `Node 版本过低（${this.prereq.node?.version ?? '未知'}）`
            : this.prereq.kind === 'node-not-executable'
              ? 'dsh.nodePath 指向批处理脚本'
              : this.prereq.kind === 'engine-unsupported'
                ? `DSH 版本不支持（${this.prereq.engine?.version ?? '未知'}）`
                : '未找到 DSH 引擎'
      this.statusBar.render(
        '$(warning) DSH-Studio',
        `${what}\n点击打开检查表\n项目：${this.workspaceRoot ?? '未打开'}`,
      )
      return
    }
    switch (this.phase) {
      case 'starting':
        text = '$(sync~spin) DSH-Studio'
        break
      case 'stopping':
        text = '$(sync~spin) DSH-Studio'
        break
      case 'ready':
        text = `$(check) DSH-Studio${unresponsive ? ' · 未响应' : ''}`
        break
      case 'failed':
        text = '$(error) DSH-Studio'
        break
      default:
        text = '$(circle-slash) DSH-Studio'
    }
    const tooltip = [
      `状态：${this.phase}`,
      this.engineHandle === undefined ? '引擎：未启动' : `引擎：pid ${this.engineHandle.pid} · 端口 ${this.engineHandle.port} · ${this.engineHandle.version}`,
      `页面：${bridgeState}`,
      `项目：${this.workspaceRoot ?? '未打开'}`,
      `home：${this.home}`,
    ].join('\n')
    this.statusBar.render(text, tooltip)
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function killPidSync(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return
  // The sync path cannot use spawn, so Windows kills the whole tree with taskkill.
  const command = platform.killTreeCommand(pid)
  if (command !== undefined) {
    try {
      execFileSync(command.command, command.args, { timeout: 2_000, windowsHide: true, stdio: 'ignore' })
    } catch {
    }
    return
  }
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
    }
  }
}

function ensureFolderProtocol(input: string): string {
  return input.endsWith('/') ? input : `${input}/`
}

function asUri(value: unknown): vscode.Uri | undefined {
  if (value instanceof vscode.Uri) return value
  if (typeof value === 'string' && value !== '') return vscode.Uri.file(value)
  if (typeof value === 'object' && value !== null) {
    const record = value as { fsPath?: unknown }
    if (typeof record.fsPath === 'string' && record.fsPath !== '') return vscode.Uri.file(record.fsPath)
  }
  return undefined
}

function existsDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}
