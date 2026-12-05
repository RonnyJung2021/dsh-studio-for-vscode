import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import * as platform from './platform'

const execFileAsync = promisify(execFile)
const MAX_BYTES = 12 * 1024 * 1024
/** 读图总预算：页面侧 clipboard.read 默认 10s 超时，后端不能各自等满。 */
const TOTAL_BUDGET_MS = 6_000
const CLASS_TIMEOUT_MS = 2_500
/** WSL 互操作要冷启动 Windows PowerShell（约 1–2s），单独给一个上限，仍受总预算约束。 */
const WSL_TIMEOUT_MS = 5_000

export interface ClipboardImage {
  mime: 'image/png'
  base64: string
}

export type ClipboardImageBackend = 'osascript' | 'powershell' | 'wl-paste' | 'xclip' | 'wsl-powershell'

/**
 * 平台原生后端（不含 WSL 兜底）：darwin 用 osascript；win32 用 PowerShell；
 * linux 用 Wayland 的 wl-paste，其次 X11 的 xclip；都没有时 undefined（页面不显示提示）。
 */
export function nativeClipboardBackend(facts: platform.PlatformFacts = platform.currentFacts()): ClipboardImageBackend | undefined {
  if (facts.os === 'darwin') return 'osascript'
  if (facts.os === 'win32') return 'powershell'
  if (facts.os !== 'linux') return undefined
  if (commandInPath(facts, 'wl-paste')) return 'wl-paste'
  if (commandInPath(facts, 'xclip')) return 'xclip'
  return undefined
}

/**
 * CLIP-02：按平台选后端（L-VS-03）。
 *
 * WSLg 的剪贴板桥只提供 `image/bmp`，`wl-paste --type image/png` 必然失败，
 * 所以 WSL 下把 linux 原生后端升级为互操作 PowerShell；原生工具仍用于能力探测与降级判断。
 */
export function clipboardImageBackend(facts: platform.PlatformFacts = platform.currentFacts()): ClipboardImageBackend | undefined {
  const native = nativeClipboardBackend(facts)
  if (native === 'wl-paste' || native === 'xclip') {
    return platform.wslInteropPowershell(facts) !== undefined ? 'wsl-powershell' : native
  }
  return native
}

/** CLIP-05：hello 能力表用；没有可用后端时页面不显示「粘贴图片」提示。 */
export function clipboardImageSupported(facts: platform.PlatformFacts = platform.currentFacts()): boolean {
  const backend = clipboardImageBackend(facts)
  // WSL 后端依赖 Windows 互操作；互操作被关闭时不谎报能力。
  if (backend === 'wsl-powershell') return existsSync(platform.WSL_INTEROP_POWERSHELL)
  return backend !== undefined
}

/** 任何失败都返回 undefined，不抛（CLIP-02 失败语义）。 */
export async function readClipboardImage(): Promise<ClipboardImage | undefined> {
  const facts = platform.currentFacts()
  const backend = clipboardImageBackend(facts)
  if (backend === undefined) return undefined
  const deadline = Date.now() + TOTAL_BUDGET_MS
  try {
    if (backend === 'osascript') return await readDarwin(deadline)
    if (backend === 'powershell') return await readWindows(deadline)
    if (backend === 'wsl-powershell') return await readWslWindows(deadline)
    return await readLinux(backend, deadline)
  } catch {
    return undefined
  }
}

async function readDarwin(deadline: number): Promise<ClipboardImage | undefined> {
  for (const [kind, extension] of [
    ['PNGf', 'png'],
    ['TIFF', 'tiff'],
    ['JPEG', 'jpg'],
  ] as const) {
    if (Date.now() >= deadline) return undefined
    const data = await readClipboardClass(kind)
    if (data === undefined) continue
    if (data.length > MAX_BYTES) return undefined
    if (kind === 'PNGf') return { mime: 'image/png', base64: data.toString('base64') }
    const png = await convertToPng(data, extension)
    if (png !== undefined) return { mime: 'image/png', base64: png.toString('base64') }
  }
  return undefined
}

async function readClipboardClass(kind: 'PNGf' | 'TIFF' | 'JPEG'): Promise<Buffer | undefined> {
  const { stdout } = await execFileAsync('/usr/bin/osascript', ['-e', `the clipboard as «class ${kind}»`], {
    timeout: CLASS_TIMEOUT_MS,
    maxBuffer: MAX_BYTES * 2,
  })
  const matched = /«data (?:PNGf|TIFF|JPEG)([0-9A-Fa-f]+)»/.exec(stdout)
  if (matched === null || matched[1] === undefined) return undefined
  const data = Buffer.from(matched[1], 'hex')
  return data.length > 0 ? data : undefined
}

async function convertToPng(data: Buffer, extension: string): Promise<Buffer | undefined> {
  const stamp = `${process.pid}-${Date.now()}`
  const input = path.join(os.tmpdir(), `dsh-studio-clipboard-${stamp}.${extension}`)
  const output = path.join(os.tmpdir(), `dsh-studio-clipboard-${stamp}.png`)
  try {
    await fs.writeFile(input, data)
    await execFileAsync('/usr/bin/sips', ['-s', 'format', 'png', input, '--out', output], { timeout: 5_000 })
    const png = await fs.readFile(output)
    return png.length <= MAX_BYTES ? png : undefined
  } catch {
    return undefined
  } finally {
    await fs.rm(input, { force: true }).catch(() => undefined)
    await fs.rm(output, { force: true }).catch(() => undefined)
  }
}

/**
 * Windows：必须 `-STA`（剪贴板要求单线程单元）；`-EncodedCommand` 避免引号转义；
 * 图片写临时文件读回，不能让二进制走 stdout。
 */
async function readWindows(deadline: number): Promise<ClipboardImage | undefined> {
  const budget = Math.min(CLASS_TIMEOUT_MS, deadline - Date.now())
  if (budget <= 0) return undefined
  const output = path.join(os.tmpdir(), `dsh-studio-clipboard-${process.pid}-${Date.now()}.png`)
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$image = [System.Windows.Forms.Clipboard]::GetImage()',
    'if ($image -ne $null) {',
    `  $image.Save('${output.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`,
    '  $image.Dispose()',
    '}',
  ].join('\r\n')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  try {
    await execFileAsync(
      'powershell.exe',
      ['-STA', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { timeout: budget, windowsHide: true },
    )
    const png = await fs.readFile(output)
    if (png.length === 0 || png.length > MAX_BYTES) return undefined
    return { mime: 'image/png', base64: png.toString('base64') }
  } catch {
    return undefined
  } finally {
    await fs.rm(output, { force: true }).catch(() => undefined)
  }
}

async function readLinux(
  backend: 'wl-paste' | 'xclip',
  deadline: number,
): Promise<ClipboardImage | undefined> {
  const budget = Math.min(CLASS_TIMEOUT_MS, deadline - Date.now())
  if (budget <= 0) return undefined
  const args =
    backend === 'wl-paste'
      ? ['--no-newline', '--type', 'image/png']
      : ['-selection', 'clipboard', '-t', 'image/png', '-o']
  const data = await runBuffer(backend, args, budget)
  if (data === undefined || data.length === 0 || data.length > MAX_BYTES) return undefined
  return { mime: 'image/png', base64: data.toString('base64') }
}

/**
 * L-VS-03：WSL 图片剪贴板兜底（WSLg 只把 Windows 图片暴露成 `image/bmp`）。
 *
 * - 目标路径由本进程在 `os.tmpdir()` 生成，再用 `wslpath -w` 换成 Windows/UNC 路径；
 *   固定脚本只往该路径写 PNG，不拼接任何外部输入。
 * - 固定 `-STA`（剪贴板要求单线程单元）与 `-EncodedCommand`（免引号转义）。
 * - 任何失败都返回 undefined，并清理临时文件（CLIP-02 失败语义）。
 */
async function readWslWindows(deadline: number): Promise<ClipboardImage | undefined> {
  const budget = Math.min(WSL_TIMEOUT_MS, deadline - Date.now())
  if (budget <= 0) return undefined
  const powershell = platform.wslInteropPowershell()
  if (powershell === undefined) return undefined
  const output = path.join(os.tmpdir(), `dsh-studio-clipboard-${process.pid}-${Date.now()}.png`)
  try {
    const { stdout } = await execFileAsync('wslpath', ['-w', output], { timeout: 2_000, encoding: 'utf8' })
    const windowsPath = stdout.trim()
    if (windowsPath === '') return undefined
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      'Add-Type -AssemblyName System.Drawing',
      '$image = [System.Windows.Forms.Clipboard]::GetImage()',
      'if ($image -ne $null) {',
      `  $image.Save('${windowsPath.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`,
      '  $image.Dispose()',
      '}',
    ].join('\r\n')
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    await execFileAsync(
      powershell,
      ['-STA', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { timeout: budget, windowsHide: true },
    )
    const png = await fs.readFile(output)
    if (png.length === 0 || png.length > MAX_BYTES) return undefined
    return { mime: 'image/png', base64: png.toString('base64') }
  } catch {
    return undefined
  } finally {
    await fs.rm(output, { force: true }).catch(() => undefined)
  }
}

function runBuffer(command: string, args: readonly string[], timeout: number): Promise<Buffer | undefined> {
  return new Promise<Buffer | undefined>((resolve) => {
    execFile(
      command,
      [...args],
      { timeout, maxBuffer: MAX_BYTES * 2, encoding: 'buffer', windowsHide: true },
      (error, stdout) => {
        if (error !== null) {
          resolve(undefined)
          return
        }
        const buffer = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout))
        resolve(buffer.length > 0 ? buffer : undefined)
      },
    )
  })
}

function commandInPath(facts: platform.PlatformFacts, name: string): boolean {
  const pathValue = envValue(facts.env, 'PATH')
  if (pathValue === undefined) return false
  for (const dir of pathValue.split(platform.pathDelimiter(facts))) {
    const trimmed = dir.trim().replace(/^"(.*)"$/, '$1').trim()
    if (trimmed === '') continue
    if (existsSync(path.join(trimmed, name))) return true
  }
  return false
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const lower = name.toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== lower) continue
    const value = env[key]
    if (value !== undefined && value !== '') return value
  }
  return undefined
}
