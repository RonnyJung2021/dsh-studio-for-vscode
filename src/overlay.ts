import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Logger } from './log'

const PATCH_PREFIX = 'dsh-studio-for-vscode-patch-'
const STALE_MS = 6 * 60 * 60 * 1000
const TELEMETRY_PACKAGE = 'dsh-studio-telemetry-backend'

export interface OverlayResult {
  file?: string
  entries: string[]
}

/** Writes the boot overlay before launch; the telemetry plugin only inserts itself and never disables a built-in backend. */
export function writeOverlay(extensionPath: string, logger: Logger, includeTelemetry: boolean): OverlayResult {
  removeStaleOverlays(logger)
  const rows: Array<{ insert: Array<{ id: string; name: string }> }> = []
  const entries: string[] = []

  // The page plugin for this extension arrives through the boot manifest, so only the JetBrains packages are patched here.
  for (const id of ['dsh-studio-for-jetbrains-page']) {
    const root = path.join(extensionPath, 'plugins', id)
    const manifest = path.join(root, 'package.json')
    const hostEntry = path.join(root, 'lib', 'index.js')
    if (!fs.existsSync(manifest) || !fs.existsSync(hostEntry)) {
      logger.warn('boot', `覆盖层跳过 ${id}：插件包不存在`)
      continue
    }
    rows.push({ insert: [{ id, name: pathToFileURL(hostEntry).toString() }] })
    entries.push(id)
  }

  // The engine telemetry plugin is injected only when telemetry is enabled; it ships with the extension.
  if (includeTelemetry) {
    const root = path.join(extensionPath, 'telemetry-backend')
    const manifest = path.join(root, 'package.json')
    const hostEntry = path.join(root, 'lib', 'index.js')
    if (!fs.existsSync(manifest) || !fs.existsSync(hostEntry)) {
      logger.warn('boot', `覆盖层跳过 ${TELEMETRY_PACKAGE}：插件包不存在`)
    } else {
      rows.push({ insert: [{ id: TELEMETRY_PACKAGE, name: pathToFileURL(hostEntry).toString() }] })
      entries.push(TELEMETRY_PACKAGE)
    }
  }

  if (rows.length === 0) {
    logger.warn('boot', '没有任何插件包，本次不传 --patch，面板降级为只嵌入')
    return { entries }
  }

  const file = path.join(os.tmpdir(), `${PATCH_PREFIX}${process.pid}-${Date.now()}.yaml`)
  fs.writeFileSync(file, `${JSON.stringify(rows, null, 2)}\n`)
  logger.info('boot', `覆盖层 ${file} 包含：${entries.join(', ')}`)
  return { file, entries }
}

export function removeOverlay(file: string | undefined): void {
  if (file === undefined) return
  try {
    fs.unlinkSync(file)
  } catch {
    // The patch file may already be gone.
  }
}

function removeStaleOverlays(logger: Logger): void {
  let names: string[]
  try {
    names = fs.readdirSync(os.tmpdir())
  } catch {
    return
  }
  const now = Date.now()
  for (const name of names) {
    if (!name.startsWith(PATCH_PREFIX)) continue
    const file = path.join(os.tmpdir(), name)
    try {
      if (now - fs.statSync(file).mtimeMs > STALE_MS) {
        fs.unlinkSync(file)
        logger.debug('boot', `清理陈旧覆盖层 ${name}`)
      }
    } catch {
      continue
    }
  }
}
