import * as vscode from 'vscode'
import type { Logger } from './log'

export type StatusTone = 'idle' | 'ok' | 'warn' | 'error'
export type StatusPhase = 'idle' | 'starting' | 'ready' | 'failed' | 'stopping'

export interface PastedImage {
  mime: string
  base64: string
}

export interface PanelCallbacks {
  onShellReady(): void
  onFrameLoaded(): void
  onPageMessage(message: unknown): void
  onAction(action: string): void
  onPaste(text: string, images: readonly PastedImage[]): void
  onDispose(): void
}

/** 面板 = webview 外壳（工具栏 + iframe），页面永远在 iframe 里（D4）。 */
export class PanelController implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined
  private shellReady = false
  private outbox: unknown[] = []
  private frameUrl: string | undefined
  private readonly disposables: vscode.Disposable[] = []

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly log: Logger,
    private readonly callbacks: PanelCallbacks,
  ) {}

  get isOpen(): boolean {
    return this.panel !== undefined
  }

  get webviewVisible(): boolean {
    return this.panel?.visible ?? false
  }

  show(): void {
    if (this.panel !== undefined) return
    const panel = vscode.window.createWebviewPanel('dsh.panel', 'dsh studio', vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
      retainContextWhenHidden: true,
    })
    this.panel = panel
    this.shellReady = false
    this.outbox = []
    // 页签图标：不设 iconPath 时 VS Code 会给 webview 页签画默认的地球图标。
    // 32×32 是给缩放留的余量；工作台按 16px 显示（CSS background-size: 16px）。
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'tab.png')
    panel.webview.html = this.html(panel.webview)
    panel.onDidDispose(() => this.handleDispose(), null, this.disposables)
    panel.webview.onDidReceiveMessage((message: unknown) => this.handleMessage(message), null, this.disposables)
    this.log.info('panel', '面板已创建')
  }

  reveal(preserveFocus = false): void {
    this.panel?.reveal(undefined, preserveFocus)
  }

  setFrameUrl(url: string): void {
    this.frameUrl = url
    if (this.shellReady) this.postNow({ kind: 'frame', url })
  }

  setStatus(text: string, tone: StatusTone, phase: StatusPhase): void {
    this.post({ kind: 'status', text, tone, phase })
  }

  setProgress(text: string): void {
    this.post({ kind: 'progress', text })
  }

  postPage(message: unknown): void {
    this.post({ kind: 'page', m: message })
  }

  dispose(): void {
    for (const item of this.disposables.splice(0)) item.dispose()
    this.panel?.dispose()
    this.panel = undefined
  }

  private post(message: unknown): void {
    if (this.panel === undefined) return
    if (!this.shellReady) {
      this.outbox.push(message)
      return
    }
    this.postNow(message)
  }

  private postNow(message: unknown): void {
    void this.panel?.webview.postMessage(message)
  }

  private handleMessage(message: unknown): void {
    if (typeof message !== 'object' || message === null) return
    const value = message as Record<string, unknown>
    switch (value.kind) {
      case 'ready':
        this.shellReady = true
        for (const queued of this.outbox.splice(0)) this.postNow(queued)
        if (this.frameUrl !== undefined) this.postNow({ kind: 'frame', url: this.frameUrl })
        this.callbacks.onShellReady()
        break
      case 'frame-loaded':
        this.callbacks.onFrameLoaded()
        break
      case 'page':
        this.callbacks.onPageMessage(value.m)
        break
      case 'action':
        if (typeof value.action === 'string') this.callbacks.onAction(value.action)
        break
      case 'paste':
        this.callbacks.onPaste(
          typeof value.text === 'string' ? value.text : '',
          Array.isArray(value.images)
            ? value.images.filter(
                (item): item is PastedImage =>
                  typeof item === 'object' &&
                  item !== null &&
                  typeof (item as PastedImage).mime === 'string' &&
                  typeof (item as PastedImage).base64 === 'string',
              )
            : [],
        )
        break
      default:
        break
    }
  }

  private handleDispose(): void {
    for (const item of this.disposables.splice(0)) item.dispose()
    this.panel = undefined
    this.shellReady = false
    this.outbox = []
    this.log.info('panel', '面板已关闭（引擎继续运行）')
    this.callbacks.onDispose()
  }

  private html(webview: vscode.Webview): string {
    const media = (name: string): vscode.Uri =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', name))
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource}; frame-src http://127.0.0.1:*;">
  <link rel="stylesheet" href="${media('shell.css').toString()}">
  <title>dsh studio</title>
</head>
<body>
  <header class="toolbar" data-phase="idle">
    <div class="toolbar-group toolbar-left">
      <div id="status" class="badge" data-tone="idle">
        <span class="badge-icon" aria-hidden="true">
        <svg class="badge-svg icon-ok" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4 6.2 11.4 12.8 4.6"/></svg>
        <svg class="badge-svg icon-warn" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M8 2.6a5.4 5.4 0 1 0 5.4 5.4"/></svg>
        <svg class="badge-svg icon-error" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="5.4"/><path d="M8 4.9v3.7"/><path d="M8 11.2h.01"/></svg>
        <svg class="badge-svg icon-idle" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="8" cy="8" r="5.4"/></svg>
        </span>
        <span id="status-text" class="badge-text">已停止</span>
      </div>
      <button class="icon-button" type="button" data-action="start" title="启动" aria-label="启动"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.2 3.6 12 8l-6.8 4.4z" fill="currentColor"/></svg></button>
      <button class="icon-button" type="button" data-action="reload" title="重新加载页面" aria-label="重新加载页面"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 8A5.2 5.2 0 1 1 11.7 4.3"/><path d="M13.2 2.8v3h-3"/></svg></button>
      <button class="icon-button" type="button" data-action="browser" title="在浏览器打开" aria-label="在浏览器打开"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.4"/><path d="M2.6 8h10.8"/><path d="M8 2.6c1.6 1.5 2.5 3.4 2.5 5.4S9.6 11.9 8 13.4C6.4 11.9 5.5 10 5.5 8S6.4 4.1 8 2.6z"/></svg></button>
    </div>
    <div class="toolbar-group toolbar-right">
      <button class="icon-button" type="button" data-action="restart" title="重启引擎" aria-label="重启引擎"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.8 8A5.2 5.2 0 1 0 4.3 4.3"/><path d="M2.8 2.8v3h3"/></svg></button>
      <button class="icon-button icon-danger" type="button" data-action="stop" title="停止引擎" aria-label="停止引擎"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><rect x="4.6" y="4.6" width="6.8" height="6.8" rx="1.3"/></svg></button>
      <button class="icon-button" type="button" data-action="logs" title="日志" aria-label="日志"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.4"/><path d="M4.8 6.4 6.9 8.5 4.8 10.6"/><path d="M8.4 10.6h3"/></svg></button>
    </div>
  </header>
  <main id="stage">
    <section id="placeholder" class="placeholder">
      <div class="spinner" aria-hidden="true"></div>
      <p id="placeholder-text">正在启动 DSH…</p>
    </section>
    <iframe id="frame" class="frame hidden" title="DSH" allow="clipboard-read; clipboard-write"></iframe>
  </main>
  <script src="${media('shell.js').toString()}"></script>
</body>
</html>`
  }
}
