import * as vscode from 'vscode'
import { Logger } from './log'
import { StudioWindow } from './window'

let active: StudioWindow | undefined
let logger: Logger | undefined

/** Second trust gate: activation returns early when the workspace is untrusted. */
export function activate(context: vscode.ExtensionContext): void {
  if (!vscode.workspace.isTrusted) return

  const log = new Logger(context)
  logger = log
  const studio = new StudioWindow(context, log)
  active = studio

  context.subscriptions.push(
    vscode.commands.registerCommand('dsh.open', () => studio.open()),
    vscode.commands.registerCommand('dsh.stop', () => studio.stop()),
    vscode.commands.registerCommand('dsh.restart', () => studio.restart()),
    vscode.commands.registerCommand('dsh.openInBrowser', () => studio.openInBrowser()),
    vscode.commands.registerCommand('dsh.logs', () => studio.showLogs()),
    vscode.commands.registerCommand('dsh.doctor', () => studio.doctor()),
    vscode.commands.registerCommand('dsh.addToSession', (...args: unknown[]) => studio.addReference(args, false)),
    vscode.commands.registerCommand('dsh.addToNewSession', (...args: unknown[]) => studio.addReference(args, true)),
    { dispose: () => studio.disposeSync() },
    log,
  )

  log.info('env', '[env] 扩展已激活（工作区已信任）')
  // Trusted projects open the panel and engine on activation; remote windows stay manual.
  if (vscode.env.remoteName === undefined && (vscode.workspace.workspaceFolders?.length ?? 0) > 0) {
    void studio.open()
  }
}

export function deactivate(): void {
  const studio = active
  active = undefined
  studio?.disposeSync()
  logger?.dispose()
  logger = undefined
}
