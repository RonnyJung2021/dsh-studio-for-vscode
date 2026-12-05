import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { execFileSync } from 'node:child_process'


export type Os = 'darwin' | 'win32' | 'linux' | 'other'

export interface PlatformFacts {
  os: Os
  arch: string
  home: string
  env: NodeJS.ProcessEnv
  tmpdir: string
}

let factsOverride: PlatformFacts | undefined

export function currentFacts(): PlatformFacts {
  if (factsOverride !== undefined) return factsOverride
  return {
    os: normalizeOs(process.platform),
    arch: process.arch,
    home: os.homedir(),
    env: process.env,
    tmpdir: os.tmpdir(),
  }
}

export function withFactsForTest<T>(facts: PlatformFacts, run: () => T): T {
  const previous = factsOverride
  factsOverride = facts
  try {
    return run()
  } finally {
    factsOverride = previous
  }
}

function normalizeOs(value: string): Os {
  if (value === 'darwin') return 'darwin'
  if (value === 'win32') return 'win32'
  if (value === 'linux') return 'linux'
  return 'other'
}

export function isWindows(facts: PlatformFacts = currentFacts()): boolean {
  return facts.os === 'win32'
}

export function nodeFileNames(facts: PlatformFacts = currentFacts()): string[] {
  return facts.os === 'win32' ? ['node.exe'] : ['node']
}

/** On Windows the X_OK bit is meaningless; a regular file is enough. */
export function requiresExecutableBit(facts: PlatformFacts = currentFacts()): boolean {
  return facts.os !== 'win32'
}

/** POSIX needs a detached process group for negative-pid signals; Windows has none. */
export function spawnDetached(facts: PlatformFacts = currentFacts()): boolean {
  return facts.os !== 'win32'
}

/** Windows MAX_PATH; a longer cwd makes spawn fail with ENOENT even though node.exe exists. */
export const WINDOWS_MAX_PATH = 260

export function needsLongPathHint(cwd: string, facts: PlatformFacts = currentFacts()): boolean {
  return facts.os === 'win32' && cwd.length >= WINDOWS_MAX_PATH
}

/** Returns undefined when the registry value cannot be read; callers only add a hint. */
export function windowsLongPathsEnabled(facts: PlatformFacts = currentFacts()): boolean | undefined {
  if (facts.os !== 'win32') return true
  try {
    const output = execFileSync(
      'reg.exe',
      ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem', '/v', 'LongPathsEnabled'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 },
    )
    if (!/LongPathsEnabled\s+REG_DWORD\s+/i.test(output)) return undefined
    return /LongPathsEnabled\s+REG_DWORD\s+0x1\b/i.test(output)
  } catch {
    return undefined
  }
}

export function longPathHint(cwd: string): string {
  return (
    `项目路径有 ${cwd.length} 个字符，超过 Windows 默认上限 ${WINDOWS_MAX_PATH}；` +
    '请开启长路径支持（注册表 HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem 的 ' +
    'LongPathsEnabled=1，之后重启 IDE），或把项目放到更短的路径。'
  )
}

export function pathDelimiter(facts: PlatformFacts = currentFacts()): string {
  return facts.os === 'win32' ? ';' : ':'
}

export type LoginShellScript = 'path' | 'command-v-dsh'

const SHELL_SCRIPTS: Record<LoginShellScript, string> = {
  path: 'printf %s "$PATH"',
  'command-v-dsh': 'command -v dsh',
}

export interface ShellProbe {
  command: string
  args: string[]
}

/** POSIX login-shell probes: -ilc, then -lc, then -c; sh/dash/ash only accept -c. */
export function loginShellProbes(
  facts: PlatformFacts = currentFacts(),
  script: LoginShellScript = 'path',
): ShellProbe[] {
  if (facts.os === 'win32') return []
  const command = loginShell(facts)
  const body = SHELL_SCRIPTS[script]
  const base = path.posix.basename(command).toLowerCase()
  const flags = base === 'sh' || base === 'dash' || base === 'ash' ? ['-c'] : ['-ilc', '-lc', '-c']
  return flags.map((flag) => ({ command, args: [flag, body] }))
}

export function loginShellProbe(
  facts: PlatformFacts = currentFacts(),
  script: LoginShellScript = 'path',
): ShellProbe | undefined {
  return loginShellProbes(facts, script)[0]
}

function loginShell(facts: PlatformFacts): string {
  const configured = envValue(facts.env, 'SHELL')?.trim()
  if (configured !== undefined && configured !== '') return configured
  return facts.os === 'darwin' ? '/bin/zsh' : '/bin/sh'
}

export function npmCacheRoots(facts: PlatformFacts = currentFacts()): string[] {
  const roots: string[] = []
  const configured = envValue(facts.env, 'npm_config_cache')
  if (configured !== undefined && configured.trim() !== '') roots.push(configured.trim())
  if (facts.os === 'win32') {
    const local = envValue(facts.env, 'LOCALAPPDATA')
    if (local !== undefined && local !== '') roots.push(joinPath(facts, local, 'npm-cache'))
    const roaming = envValue(facts.env, 'APPDATA')
    if (roaming !== undefined && roaming !== '') roots.push(joinPath(facts, roaming, 'npm-cache'))
  } else {
    roots.push(joinPath(facts, facts.home, '.npm'))
  }
  return dedupe(roots)
}

export function globalModuleRoots(facts: PlatformFacts = currentFacts(), npmPrefix?: string): string[] {
  const roots: string[] = []
  if (npmPrefix !== undefined && npmPrefix.trim() !== '') {
    roots.push(moduleRootFromPrefix(facts, npmPrefix.trim()))
  }
  if (facts.os === 'win32') {
    const roaming = envValue(facts.env, 'APPDATA')
    if (roaming !== undefined && roaming !== '') roots.push(joinPath(facts, roaming, 'npm', 'node_modules'))
  } else {
    if (facts.os === 'darwin') {
      roots.push('/opt/homebrew/lib/node_modules')
      roots.push('/usr/local/lib/node_modules')
    } else {
      roots.push('/usr/local/lib/node_modules')
      roots.push('/usr/lib/node_modules')
    }
    roots.push(joinPath(facts, facts.home, '.npm-global', 'lib', 'node_modules'))
    for (const nvmRoot of nvmModuleRoots(facts)) roots.push(nvmRoot)
  }
  return dedupe(roots)
}

function moduleRootFromPrefix(facts: PlatformFacts, prefix: string): string {
  const normalized = prefix.replace(/[\\/]+$/, '')
  if (path.posix.basename(normalized.replace(/\\/g, '/')) === 'node_modules') return normalized
  return facts.os === 'win32'
    ? joinPath(facts, normalized, 'node_modules')
    : joinPath(facts, normalized, 'lib', 'node_modules')
}

function nvmModuleRoots(facts: PlatformFacts): string[] {
  const configured = envValue(facts.env, 'NVM_DIR')
  const root = configured !== undefined && configured !== '' ? configured : joinPath(facts, facts.home, '.nvm')
  const versions = joinPath(facts, root, 'versions', 'node')
  let names: string[]
  try {
    names = fs.readdirSync(versions)
  } catch {
    return []
  }
  return names
    .sort((left, right) => compareNamesDescending(left, right))
    .map((name) => joinPath(facts, versions, name, 'lib', 'node_modules'))
}

function compareNamesDescending(left: string, right: string): number {
  return right.localeCompare(left, 'en', { numeric: true })
}

export function killTreeCommand(
  pid: number,
  facts: PlatformFacts = currentFacts(),
): { command: string; args: string[] } | undefined {
  if (facts.os !== 'win32') return undefined
  return { command: 'taskkill', args: ['/PID', String(pid), '/T', '/F'] }
}

export function toNativePath(input: string, facts: PlatformFacts = currentFacts()): string {
  if (facts.os !== 'win32') return input
  const raw = normalizeSlashes(input)
  if (raw.startsWith('//')) return `\\\\${raw.slice(2).replace(/\//g, '\\')}`
  const drive = /^\/?([A-Za-z]):(\/.*)?$/.exec(raw)
  if (drive !== null) {
    const letter = (drive[1] ?? '').toUpperCase()
    const rest = (drive[2] ?? '').replace(/\//g, '\\')
    return `${letter}:${rest === '' ? '\\' : rest}`
  }
  return raw.replace(/\//g, '\\')
}

/** Protocol paths are POSIX-shaped: /opt/x, /C:/x, //server/share/x. */
export function toProtocolPath(input: string, facts: PlatformFacts = currentFacts()): string {
  if (facts.os !== 'win32') return input
  const raw = normalizeSlashes(input)
  if (raw.startsWith('//')) return raw.replace(/\/{2,}/g, '/').replace(/^\/+/, '//')
  const drive = /^\/?([A-Za-z]):(\/.*)?$/.exec(raw)
  if (drive !== null) return `/${(drive[1] ?? '').toUpperCase()}:${drive[2] ?? '/'}`
  return raw
}

function normalizeSlashes(input: string): string {
  return input.replace(/\\/g, '/')
}

/** macOS compares realpaths; Windows normalizes drive-letter case only, not full case. */
export function samePath(left: string, right: string, facts: PlatformFacts = currentFacts()): boolean {
  return comparablePath(left, facts) === comparablePath(right, facts)
}

function comparablePath(input: string, facts: PlatformFacts): string {
  let value = input
  if (facts.os === 'darwin') {
    try {
      value = fs.realpathSync(value)
    } catch {
    }
  }
  const protocol = toProtocolPath(value, facts)
  const trimmed = protocol.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}

/** Expands ~ and known %VAR% values; unknown variables are left untouched. */
export function expandPath(input: string, facts: PlatformFacts = currentFacts()): string {
  if (input === '~') return facts.home
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return joinPath(facts, facts.home, input.slice(2))
  }
  return expandEnvVars(input, facts)
}

function expandEnvVars(input: string, facts: PlatformFacts): string {
  return input.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (whole, name: string) => {
    const value = envValue(facts.env, name)
    return value === undefined ? whole : value
  })
}

/** .cmd/.bat/.ps1 shims cannot be spawned without a shell. */
export function isCmdShim(input: string): boolean {
  return /\.(?:cmd|bat|ps1)$/i.test(input.trim())
}

export interface EngineEnvInput {
  base: NodeJS.ProcessEnv
  facts?: PlatformFacts
  home: string
  binDir?: string
}

/** Windows keys are case-insensitive: drop all path variants, then set one uppercase PATH. */
export function buildEngineEnv(input: EngineEnvInput): NodeJS.ProcessEnv {
  const facts = input.facts ?? currentFacts()
  const env: NodeJS.ProcessEnv = { ...input.base }
  let pathValue: string | undefined
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') {
      if (pathValue === undefined && env[key] !== undefined) pathValue = env[key]
      delete env[key]
      continue
    }
    if (key.startsWith('VSCODE_')) delete env[key]
    // Strip inherited DSH_TELEMETRY_* so a disabled switch stays invisible to the engine.
    if (key.startsWith('DSH_TELEMETRY_')) delete env[key]
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  env.DSH_HOME = input.home
  const segments = [input.binDir, pathValue].filter((item): item is string => item !== undefined && item !== '')
  if (segments.length > 0) env.PATH = segments.join(pathDelimiter(facts))
  return env
}

export interface ReadyLine {
  port: number
  tokenUrl: string
}

const READY_LINE = /^dsh web: (http:\/\/127\.0\.0\.1:(\d+)\/\?token=([^\s]+))/
const ANSI = /\x1b\[[0-9;]*m/g

/** Strips ANSI and CR, then keeps the last valid ready line. */
export function parseReadyLine(raw: string): ReadyLine | undefined {
  const text = raw.replace(ANSI, '').replace(/\r/g, '')
  let found: ReadyLine | undefined
  for (const line of text.split('\n')) {
    const matched = READY_LINE.exec(line)
    if (matched === null) continue
    const tokenUrl = matched[1]
    const port = Number(matched[2])
    const token = matched[3]
    if (tokenUrl === undefined || token === undefined || token === '') continue
    if (!Number.isInteger(port) || port < 1 || port > 65_535) continue
    found = { port, tokenUrl }
  }
  return found
}

export type ArchTag = 'arm64' | 'x64' | 'x86' | 'other'

export function archTag(facts: PlatformFacts = currentFacts()): ArchTag {
  const arch = facts.arch.toLowerCase()
  if (arch === 'arm64' || arch === 'aarch64') return 'arm64'
  if (arch === 'x64' || arch === 'amd64') return 'x64'
  if (arch === 'ia32' || arch === 'x86') return 'x86'
  return 'other'
}

export function platformTag(facts: PlatformFacts = currentFacts()): string {
  return `${facts.os}-${archTag(facts)}`
}

/** WSL detection: WSL_DISTRO_NAME, else "microsoft" in /proc/sys/kernel/osrelease. */
export function isWsl(facts: PlatformFacts = currentFacts()): boolean {
  if (facts.os !== 'linux') return false
  const distro = envValue(facts.env, 'WSL_DISTRO_NAME')
  if (distro !== undefined && distro.trim() !== '') return true
  try {
    return /microsoft/i.test(fs.readFileSync('/proc/sys/kernel/osrelease', 'utf8'))
  } catch {
    return false
  }
}

/** Fixed PowerShell path for WSL interop; loopback only and never built from external input. */
export const WSL_INTEROP_POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'

export function wslInteropPowershell(facts: PlatformFacts = currentFacts()): string | undefined {
  return isWsl(facts) ? WSL_INTEROP_POWERSHELL : undefined
}

export function externalOpenCommands(facts: PlatformFacts = currentFacts()): string[] {
  if (facts.os !== 'linux') return []
  return isWsl(facts) ? ['wslview', 'xdg-open'] : ['xdg-open']
}

/** Enforces 0600/0700 on POSIX; Windows returns false and the caller logs it. */
export function applyPrivateMode(
  target: string,
  mode: number,
  facts: PlatformFacts = currentFacts(),
): boolean {
  if (facts.os === 'win32') return false
  try {
    fs.chmodSync(target, mode)
    return true
  } catch {
    return false
  }
}

export function posixPermissionsSupported(facts: PlatformFacts = currentFacts()): boolean {
  return facts.os !== 'win32'
}

export interface InstallCommand {
  command: string
  label: string
}

export interface NodeInstallHint {
  platformLabel: string
  commands: InstallCommand[]
  hint?: string
}

export const NODE_DOWNLOAD_URL = 'https://nodejs.org/en/download'

/** Node floor 22.18.0 because lib/bin.js uses import.meta.main; only 0.2 is verified. */
export const DSH_VERSION = '0.2.2-rc.5'
export const DSH_INSTALL_COMMAND = `npm i -g @deepseek-ai/dsh@${DSH_VERSION}`
export const DSH_SUPPORTED_RANGE = '>=0.2.0 <0.3.0'
export const MIN_NODE_VERSION = '22.18.0'
export const RECOMMENDED_NODE_MAJOR = '24'

/** Compares the first three segments only, ignoring a v prefix and prerelease suffixes. */
export function compareVersions(left: string, right: string): number {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === null || b === null) return 0
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/** Unparsable versions count as unsupported. */
export function inTestedRange(version: string): boolean {
  const parsed = parseVersion(version)
  if (parsed === null) return false
  return compareVersions(version, '0.2.0') >= 0 && compareVersions(version, '0.3.0') < 0
}

export function meetsMinimumNode(version: string): boolean {
  return parseVersion(version) !== null && compareVersions(version, MIN_NODE_VERSION) >= 0
}

function parseVersion(version: string): [number, number, number] | null {
  const matched = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (matched === null) return null
  return [Number(matched[1]), Number(matched[2]), Number(matched[3])]
}

export function nodeInstallHint(facts: PlatformFacts = currentFacts()): NodeInstallHint {
  switch (facts.os) {
    case 'darwin':
      return {
        platformLabel: 'macOS',
        commands: [{ command: 'brew install node', label: '复制 brew 命令' }],
      }
    case 'win32':
      return {
        platformLabel: 'Windows',
        commands: [
          { command: 'winget install OpenJS.NodeJS.LTS', label: '复制 winget 命令' },
          { command: 'choco install nodejs-lts', label: '复制 choco 命令' },
        ],
      }
    case 'linux':
      return {
        platformLabel: 'Linux',
        commands: [
          {
            command: `curl -fsSL https://deb.nodesource.com/setup_${RECOMMENDED_NODE_MAJOR}.x | sudo -E bash - && sudo apt install -y nodejs`,
            label: '复制 NodeSource 命令',
          },
        ],
        hint: `最低要求 ${MIN_NODE_VERSION}；发行版自带的 Node 通常过旧，建议按上面的命令装 ${RECOMMENDED_NODE_MAJOR} LTS，或用 nvm。`,
      }
    default:
      return { platformLabel: '未知平台', commands: [] }
  }
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const lower = name.toLowerCase()
  if (env[name] !== undefined) {
    const direct = env[name]
    if (direct !== undefined && direct !== '') return direct
  }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== lower) continue
    const value = env[key]
    if (value !== undefined && value !== '') return value
  }
  return undefined
}

function joinPath(facts: PlatformFacts, ...parts: string[]): string {
  return facts.os === 'win32' ? path.win32.join(...parts) : path.posix.join(...parts)
}

function dedupe(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    if (value === '') continue
    const key = value.replace(/[\\/]+$/, '')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(value)
  }
  return out
}
