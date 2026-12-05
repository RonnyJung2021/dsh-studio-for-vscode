import * as vscode from 'vscode'

/** Renders only; the text is composed by the caller. */
export class StatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem

  constructor() {
    // Right-aligned at priority 10 with no explicit color, so the theme foreground adapts.
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 10)
    this.item.name = 'DSH-Studio'
    this.item.command = 'dsh.open'
    this.item.text = '$(circle-slash) DSH-Studio'
    this.item.tooltip = 'DSH-Studio'
    this.item.show()
  }

  render(text: string, tooltip: string): void {
    this.item.text = text
    this.item.tooltip = tooltip
  }

  dispose(): void {
    this.item.dispose()
  }
}
