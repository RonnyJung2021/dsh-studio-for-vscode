import * as fs from 'node:fs'
import * as vscode from 'vscode'
import { checkPrerequisites, clearDiscoveryCache, TESTED_ENGINE_RANGE, type Prereq } from './engine'
import type { Logger } from './log'
import * as platform from './platform'

const NODE_DOWNLOAD = platform.NODE_DOWNLOAD_URL
const DSH_INSTALL = platform.DSH_INSTALL_COMMAND
const MIN_NODE = platform.MIN_NODE_VERSION

export interface SetupActions {
  onStart(report: Prereq): void
  onReport(report: Prereq): void
  onDispose(): void
}

/** First-run setup panel with Node, DSH, and start rows. */
export class SetupPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined
  private report: Prereq
  private readonly disposables: vscode.Disposable[] = []

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly logger: Logger,
    private readonly actions: SetupActions,
  ) {
    this.report = { kind: 'ready' }
  }

  get isOpen(): boolean {
    return this.panel !== undefined
  }

  show(report: Prereq): void {
    this.report = report
    if (this.panel !== undefined) {
      this.panel.reveal(undefined, true)
      this.render()
      return
    }
    const panel = vscode.window.createWebviewPanel('dsh.setup', 'dsh-studio-for-vscode', vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
      retainContextWhenHidden: true,
    })
    this.panel = panel
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'tab.png')
    panel.onDidDispose(() => this.handleDispose(), null, this.disposables)
    panel.webview.onDidReceiveMessage((message: unknown) => void this.handleMessage(message), null, this.disposables)
    this.render()
    this.logger.info('panel', '检查表已创建')
  }

  dispose(): void {
    this.panel?.dispose()
    this.panel = undefined
    for (const item of this.disposables.splice(0)) item.dispose()
  }

  private handleDispose(): void {
    this.panel = undefined
    for (const item of this.disposables.splice(0)) item.dispose()
    this.actions.onDispose()
  }

  private async handleMessage(message: unknown): Promise<void> {
    if (typeof message !== 'object' || message === null) return
    const kind = (message as Record<string, unknown>).kind
    if (typeof kind !== 'string') return
    switch (kind) {
      case 'open-node':
        await vscode.env.openExternal(vscode.Uri.parse(NODE_DOWNLOAD))
        return
      case 'copy-brew':
      case 'copy-command': {
        const command = commandOf(message) || (kind === 'copy-brew' ? 'brew install node' : '')
        if (command === '') return
        await vscode.env.clipboard.writeText(command)
        void vscode.window.showInformationMessage(`dsh-studio-for-vscode: 已复制安装命令：${command}`)
        return
      }
      case 'install-dsh': {
        const terminal = vscode.window.createTerminal('dsh-studio-for-vscode')
        terminal.show()
        terminal.sendText(DSH_INSTALL, false)
        return
      }
      case 'copy-dsh':
        await vscode.env.clipboard.writeText(DSH_INSTALL)
        void vscode.window.showInformationMessage('dsh-studio-for-vscode: 已复制安装命令。')
        return
      case 'recheck': {
        clearDiscoveryCache()
        this.report = checkPrerequisites()
        if (this.report.error !== undefined) this.logger.warn('env', `[env] 前置检查失败：${this.report.error}`)
        if (this.report.tried !== undefined && this.report.tried.length > 0) {
          this.logger.info('env', `[env] 已尝试 ${this.report.tried.length} 个候选路径：\n${this.report.tried.join('\n')}`)
        }
        this.actions.onReport(this.report)
        this.render()
        return
      }
      case 'start':
        if (this.report.kind !== 'ready') return
        this.actions.onStart(this.report)
        return
      case 'advanced':
        await vscode.commands.executeCommand(
          'workbench.action.openSettings',
          'dsh.nodePath dsh.engineEntry dsh.harnessHome',
        )
        return
      default:
        return
    }
  }

  private render(): void {
    if (this.panel === undefined) return
    this.panel.webview.html = this.html(this.panel.webview)
  }

  private html(webview: vscode.Webview): string {
    const media = (name: string): vscode.Uri =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', name))
    const facts = platform.currentFacts()
    const hint = platform.nodeInstallHint(facts)
    const ready = this.report.kind === 'ready'
    const node = this.report.node
    const engineInfo = this.report.engine
    const nodeMissing = this.report.kind === 'node-missing'
    const nodeTooOld = this.report.kind === 'node-too-old'
    const nodeNotExecutable = this.report.kind === 'node-not-executable'
    const engineUnsupported = this.report.kind === 'engine-unsupported'
    // On macOS the brew button needs an installed brew; other platforms get their own commands.
    const nodeCommands = hint.commands.filter((item) => facts.os !== 'darwin' || findBrew() !== undefined)
    const nodeValue = nodeMissing || nodeNotExecutable
      ? nodeNotExecutable
        ? '配置项指向批处理脚本'
        : '未找到'
      : nodeTooOld
        ? `${node?.version ?? '未知'}（需要 >= ${MIN_NODE}）`
        : `${node?.version ?? '未知'}（${node?.source ?? 'unknown'}）`
    const nodeBlocked = nodeMissing || nodeTooOld || nodeNotExecutable
    const nodeTone = nodeBlocked ? 'error' : 'ok'
    const error = this.report.error ?? ''
    const tried = this.report.tried ?? []
    const engineValue =
      engineInfo === undefined
        ? nodeBlocked
          ? '先装 Node'
          : '未安装'
        : engineUnsupported
          ? `${engineInfo.version}（不在支持范围）`
          : `${engineInfo.version}（${engineInfo.source}）`
    const engineTone = engineUnsupported ? 'error' : engineInfo === undefined ? (nodeBlocked ? 'muted' : 'warn') : 'ok'

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource};">
  <link rel="stylesheet" href="${media('setup.css').toString()}">
  <title>dsh-studio-for-vscode</title>
</head>
<body>
  <main>
    <header class="head">
      <h1>dsh-studio-for-vscode</h1>
      <p>dsh-studio-for-vscode 需要 Node >= ${MIN_NODE} 与本机安装的 DSH ${TESTED_ENGINE_RANGE} 引擎。缺什么补什么，装完点“重新检查”。</p>
    </header>

    <section class="row" data-tone="${nodeTone}">
      <div class="label">Node</div>
      <div class="value">${escapeHtml(nodeValue)}</div>
      <div class="actions">
        <button data-action="open-node" type="button">打开 Node 下载页</button>
        ${nodeCommands
          .map(
            (item) =>
              `<button data-action="copy-command" data-command="${escapeHtml(item.command)}" type="button">${escapeHtml(item.label)}</button>`,
          )
          .join('')}
      </div>
    </section>

    <section class="row" data-tone="${engineTone}">
      <div class="label">DSH</div>
      <div class="value">${escapeHtml(engineValue)}</div>
      <div class="actions">
        <button data-action="install-dsh" type="button" ${nodeBlocked ? 'disabled' : ''}>在终端安装</button>
        <button data-action="copy-dsh" type="button" ${nodeBlocked ? 'disabled' : ''}>复制命令</button>
      </div>
    </section>

    <section class="row" data-tone="${ready ? 'ok' : 'muted'}">
      <div class="label">启动</div>
      <div class="value">${ready ? '两项都就绪' : '补齐上面两项后可用'}</div>
      <div class="actions">
        <button class="primary" data-action="start" type="button" ${ready ? '' : 'disabled'}>启动 DSH</button>
      </div>
    </section>

    ${error === '' ? '' : `<p class="warning">${escapeHtml(error)}</p>`}
    <p class="hint">已验证范围：Node >= ${MIN_NODE}，DSH ${TESTED_ENGINE_RANGE}；安装命令会装 ${platform.DSH_VERSION}。</p>
    ${hint.hint === undefined ? '' : `<p class="hint">${escapeHtml(hint.hint)}</p>`}
    ${nodeBlocked ? '<p class="hint">没有可用的 Node 时不会尝试安装 DSH。</p>' : ''}
    ${tried.length === 0 ? '' : `<details class="tried"><summary>查看已尝试的路径（${tried.length}）</summary><pre>${escapeHtml(tried.join('\n'))}</pre></details>`}

    <footer>
      <button data-action="recheck" type="button">重新检查</button>
      <button data-action="advanced" type="button" class="link">高级设置</button>
    </footer>
  </main>
  <script src="${media('setup.js').toString()}"></script>
</body>
</html>`
  }
}

function findBrew(): string | undefined {
  for (const candidate of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      continue
    }
  }
  return undefined
}

function commandOf(message: unknown): string {
  if (typeof message !== 'object' || message === null) return ''
  const value = (message as Record<string, unknown>).command
  return typeof value === 'string' ? value.trim() : ''
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
