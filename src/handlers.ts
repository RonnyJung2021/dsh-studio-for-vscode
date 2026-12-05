import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import { promisify } from 'node:util'
import * as vscode from 'vscode'
import { BridgeError, type HostBridge } from './bridge'
import type { Logger } from './log'
import { readClipboardImage } from './pasteboard'
import * as platform from './platform'

const execFileAsync = promisify(execFile)

/** The four host methods; each handler validates params then calls one surface method. */
export function registerHandlers(bridge: HostBridge, logger: Logger): void {
  bridge.handle('editor.openFile', async (params) => {
    logger.info('page', `editor.openFile ${JSON.stringify(params)}`)
    return openFile(params)
  })
  bridge.handle('editor.openUrl', async (params) => {
    logger.info('page', `editor.openUrl ${JSON.stringify(params)}`)
    return openUrl(params, logger)
  })
  bridge.handle('clipboard.read', async (params) => {
    logger.debug('page', `clipboard.read ${JSON.stringify(params)}`)
    return readClipboard(params)
  })
  bridge.handle('clipboard.write', async (params) => {
    logger.debug('page', `clipboard.write ${JSON.stringify(params)}`)
    return writeClipboard(params)
  })
  logger.debug('page', '宿主 handler 已注册')
}

async function openFile(params: unknown): Promise<Record<string, never>> {
  const value = asRecord(params)
  const rawPath = typeof value?.path === 'string' ? value.path : ''
  if (rawPath === '' || !isAbsolutePath(rawPath)) {
    throw new BridgeError('E_INVALID_PARAMS', 'path 必须是绝对路径（协议路径 /C:/proj/a.ts 或原生 C:\\proj\\a.ts）')
  }
  // Convert to a native path before existsSync, then open it with Uri.file(native path).
  const filePath = platform.toNativePath(rawPath, platform.currentFacts())
  if (!fs.existsSync(filePath)) throw new BridgeError('E_NOT_FOUND', `文件不存在：${filePath}`)
  const line = optionalPositiveInt(value?.line, 'line')
  const column = optionalPositiveInt(value?.column, 'column')
  const preview = typeof value?.preview === 'boolean' ? value.preview : true
  try {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath))
    const editor = await vscode.window.showTextDocument(document, { preview })
    if (line !== undefined) {
      const lineIndex = Math.min(Math.max(0, line - 1), Math.max(0, document.lineCount - 1))
      const lineText = document.lineAt(lineIndex).text
      const character = Math.min(Math.max(0, (column ?? 1) - 1), lineText.length)
      const position = new vscode.Position(lineIndex, character)
      editor.selection = new vscode.Selection(position, position)
      editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter)
    }
    return {}
  } catch (error) {
    throw new BridgeError('E_DENIED', `无法打开文件：${error instanceof Error ? error.message : String(error)}`)
  }
}

async function openUrl(params: unknown, logger: Logger): Promise<Record<string, never>> {
  const value = asRecord(params)
  const raw = typeof value?.url === 'string' ? value.url : ''
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new BridgeError('E_INVALID_PARAMS', 'url 无效')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BridgeError('E_NOT_SUPPORTED', '只打开 http(s) 链接')
  }
  const confirm = vscode.workspace.getConfiguration('dsh').get<boolean>('confirmExternalUrl', true)
  if (confirm) {
    const choice = await vscode.window.showWarningMessage(`在系统浏览器打开这个链接？\n${url.toString()}`, { modal: true }, '打开', '取消')
    if (choice !== '打开') throw new BridgeError('E_DENIED', '用户取消了打开')
  }
  const target = url.toString()
  const opened = await vscode.env.openExternal(vscode.Uri.parse(target)).then(
    (ok) => ok,
    () => false,
  )
  if (opened) return {}
  // On WSLg and Linux without a default browser openExternal returns false, so fall back per platform.
  for (const command of platform.externalOpenCommands()) {
    try {
      await execFileAsync(command, [target], { timeout: 5_000, windowsHide: true })
      logger.info('page', `editor.openUrl 由 ${command} 打开`)
      return {}
    } catch {
    }
  }
  throw new BridgeError('E_NOT_SUPPORTED', '没有可用的系统浏览器；WSL 可安装 wslu（提供 wslview）')
}

async function readClipboard(params: unknown): Promise<{ text?: string; images?: Array<{ mime: string; base64: string }> }> {
  const value = asRecord(params)
  const kinds = Array.isArray(value?.kinds) ? value.kinds.filter((item): item is string => typeof item === 'string') : []
  const result: { text?: string; images?: Array<{ mime: string; base64: string }> } = {}
  if (kinds.includes('text') || kinds.length === 0) {
    const text = await vscode.env.clipboard.readText()
    if (text !== '') result.text = text
  }
  if (kinds.includes('image')) {
    const image = await readClipboardImage()
    if (image !== undefined) result.images = [image]
  }
  return result
}

async function writeClipboard(params: unknown): Promise<Record<string, never>> {
  const value = asRecord(params)
  if (typeof value?.text !== 'string') throw new BridgeError('E_INVALID_PARAMS', 'text 必须是字符串')
  await vscode.env.clipboard.writeText(value.text)
  return {}
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined
}

function optionalPositiveInt(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1) return value
  throw new BridgeError('E_INVALID_PARAMS', `${name} 必须是 >= 1 的整数`)
}

function isAbsolutePath(input: string): boolean {
  return (
    /^\/[^/]/.test(input) || /^\/\/[^/]/.test(input) || /^[A-Za-z]:[\\/]/.test(input) || /^\\\\[^\\]/.test(input)
  )
}
