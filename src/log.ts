import * as fs from 'node:fs'
import * as path from 'node:path'
import * as vscode from 'vscode'

export type LogLevel = 'error' | 'warn' | 'info' | 'debug'
export type LogScope = 'env' | 'boot' | 'proxy' | 'panel' | 'page' | 'share' | 'telemetry'

const RANK: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 }

/** Two sinks: an OutputChannel for humans and a per-day file under logUri for later inspection. */
export class Logger implements vscode.Disposable {
  private readonly channel: vscode.OutputChannel
  private readonly file: string
  private readonly floor: number

  constructor(context: vscode.ExtensionContext) {
    this.channel = vscode.window.createOutputChannel('dsh-studio-for-vscode')
    const dir = context.logUri.fsPath
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      // Without a writable log directory only the OutputChannel remains.
    }
    this.file = path.join(dir, `dsh-${stamp()}.log`)
    const configured = vscode.workspace.getConfiguration('dsh').get<LogLevel>('logLevel', 'info')
    this.floor = RANK[configured] ?? RANK.info
  }

  error(scope: LogScope, message: string): void {
    this.write('error', scope, message)
  }

  warn(scope: LogScope, message: string): void {
    this.write('warn', scope, message)
  }

  info(scope: LogScope, message: string): void {
    this.write('info', scope, message)
  }

  debug(scope: LogScope, message: string): void {
    this.write('debug', scope, message)
  }

  show(preserveFocus = true): void {
    this.channel.show(preserveFocus)
  }

  dispose(): void {
    this.channel.dispose()
  }

  private write(level: LogLevel, scope: LogScope, message: string): void {
    if (RANK[level] > this.floor) return
    const line = `[${scope}] ${redact(message)}`
    try {
      this.channel.appendLine(line)
    } catch {
      // The channel may already be disposed while the extension shuts down.
    }
    try {
      fs.appendFileSync(this.file, `${new Date().toISOString()} ${level} ${line}\n`)
    } catch {
      // A failed file write leaves the OutputChannel as the only sink.
    }
  }
}

/** Tokens and cookies are redacted here, the single entry point used by logs and notifications. */
export function redact(text: string): string {
  return text
    .replace(/([?&]token=)[^\s&"'<>]+/gi, '$1***')
    .replace(/\btokenUrl\b\s*[:=]\s*[^\s,}"']+/gi, 'tokenUrl=***')
    .replace(/\bcookie\b\s*[:=]\s*[^\r\n]+/gi, 'cookie=***')
    .replace(/(set-cookie:\s*)[^\r\n]+/gi, '$1***')
}

function stamp(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
}
