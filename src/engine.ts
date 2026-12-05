import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as net from 'node:net'
import * as path from 'node:path'
import * as vscode from 'vscode'
import type { Logger } from './log'
import * as platform from './platform'
import { abortError, defaultHome, isPidAlive, sleep, throwIfAborted, type EngineRecord } from './record'

/** The supported engine range is defined here only; out-of-range engines never start. */
export const TESTED_ENGINE_RANGE = platform.DSH_SUPPORTED_RANGE
export const MIN_NODE_VERSION = platform.MIN_NODE_VERSION
export const READY_TIMEOUT_MS = 30_000

/** Login-shell and npm prefix probes run once; `clearDiscoveryCache()` is the only cache reset. */
let loginPathCache: string[] | undefined
let engineScanCache: EngineInfo[] | undefined
let npmPrefixCache: string | undefined | null = null

export type NodeSource = 'settings' | 'path' | 'login-shell' | 'nodejs-install'
export type EngineSource = 'settings' | 'npx-cache' | 'global-modules' | 'login-shell' | 'where-shim'

export interface NodeInfo {
  path: string
  version: string
  major: number
  source: NodeSource
}

export interface EngineInfo {
  entry: string
  packageRoot: string
  version: string
  source: EngineSource
  inRange: boolean
}

/** `node-not-executable` maps to E_NODE_NOT_EXECUTABLE. */
export type PrereqKind =
  | 'node-missing'
  | 'node-too-old'
  | 'node-not-executable'
  | 'engine-missing'
  | 'engine-unsupported'
  | 'ready'

export interface Prereq {
  kind: PrereqKind
  node?: NodeInfo
  engine?: EngineInfo
  /** Failure reason shown in the setup panel, including platform install commands. */
  error?: string
  /** Candidate paths tried during discovery, listed in the setup panel on failure. */
  tried?: string[]
}

export interface EngineHandle {
  readonly pid: number
  readonly port: number
  readonly origin: string
  readonly tokenUrl: string
  readonly version: string
  readonly cliEntry: string
  readonly exited: Promise<{ code: number | null; signal: string | null }>
  tail(): readonly string[]
  kill(graceMs?: number): Promise<void>
}

export class EngineError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail?: string,
  ) {
    super(message)
    this.name = 'EngineError'
  }
}

export function clearDiscoveryCache(): void {
  loginPathCache = undefined
  engineScanCache = undefined
  npmPrefixCache = null
}

export function checkPrerequisites(): Prereq {
  const facts = platform.currentFacts()
  const node = discoverNode(facts)
  if (node.info === undefined) {
    return {
      kind: node.notExecutable ? 'node-not-executable' : 'node-missing',
      error: node.message ?? missingNodeMessage(facts),
      tried: node.tried,
    }
  }
  if (!platform.meetsMinimumNode(node.info.version)) {
    return {
      kind: 'node-too-old',
      node: node.info,
      error: `Node ${node.info.version} 低于要求的最低版本 ${MIN_NODE_VERSION}。`,
    }
  }
  const engines = discoverEngines(facts)
  if (engines.error !== undefined) {
    return { kind: 'engine-missing', node: node.info, error: engines.error, tried: engines.tried }
  }
  if (engines.info.length === 0) {
    return {
      kind: 'engine-missing',
      node: node.info,
      error: missingEngineMessage(),
      tried: engines.tried,
    }
  }
  const supported = engines.info.filter((engine) => engine.inRange)
  if (supported.length === 0) {
    const unsupported = pickEngine(engines.info)
    return {
      kind: 'engine-unsupported',
      node: node.info,
      engine: unsupported,
      error:
        `检测到 DSH ${unsupported.version}，当前插件只支持 ${TESTED_ENGINE_RANGE}。` +
        `请安装 ${platform.DSH_VERSION}：${platform.DSH_INSTALL_COMMAND}`,
      tried: engines.tried,
    }
  }
  return { kind: 'ready', node: node.info, engine: pickEngine(supported) }
}

export function findNode(): NodeInfo | undefined {
  return discoverNode(platform.currentFacts()).info
}

interface NodeDiscovery {
  info?: NodeInfo
  notExecutable?: boolean
  message?: string
  tried: string[]
}

/** Discovery order: explicit setting (no fallback), PATH, POSIX login shell, then Windows install dirs. */
function discoverNode(facts: platform.PlatformFacts): NodeDiscovery {
  const tried: string[] = []
  const configured = setting('nodePath')
  if (configured !== '') {
    if (platform.isCmdShim(configured)) {
      return {
        notExecutable: true,
        message: `dsh.nodePath 指向批处理脚本（${configured}），无法直接执行；请改指 node 可执行文件的绝对路径。`,
        tried,
      }
    }
    const expanded = platform.expandPath(configured, facts)
    tried.push(expanded)
    const found = inspectNode(expanded, 'settings', facts)
    if (found !== undefined) return { info: found, tried }
    return { message: `dsh.nodePath 指定的路径不可用：${expanded}`, tried }
  }

  const names = platform.nodeFileNames(facts)
  for (const candidate of nodeCandidates(facts, pathDirs(envValue(facts.env, 'PATH'), facts), names)) {
    tried.push(candidate)
    const found = inspectNode(candidate, 'path', facts)
    if (found !== undefined) return { info: found, tried }
  }

  if (facts.os !== 'win32') {
    for (const dir of loginShellPath(facts)) {
      for (const name of names) {
        const candidate = joinPath(facts, dir, name)
        tried.push(candidate)
        const found = inspectNode(candidate, 'login-shell', facts)
        if (found !== undefined) return { info: found, tried }
      }
    }
    return { message: missingNodeMessage(facts), tried }
  }

  for (const candidate of windowsNodeCandidates(facts)) {
    tried.push(candidate)
    const found = inspectNode(candidate, 'nodejs-install', facts)
    if (found !== undefined) return { info: found, tried }
  }
  return { message: missingNodeMessage(facts), tried }
}

function nodeCandidates(facts: platform.PlatformFacts, dirs: readonly string[], names: readonly string[]): string[] {
  const out: string[] = []
  for (const dir of dirs) {
    for (const name of names) out.push(joinPath(facts, dir, name))
  }
  return out
}

function windowsNodeCandidates(facts: platform.PlatformFacts): string[] {
  const out: string[] = []
  const programFiles = envValue(facts.env, 'ProgramFiles')
  if (programFiles !== undefined && programFiles !== '') {
    out.push(joinPath(facts, programFiles, 'nodejs', 'node.exe'))
  }
  const local = envValue(facts.env, 'LOCALAPPDATA')
  if (local !== undefined && local !== '') {
    out.push(joinPath(facts, local, 'Programs', 'nodejs', 'node.exe'))
  }
  return out
}

export function findEngines(): EngineInfo[] {
  return discoverEngines(platform.currentFacts()).info
}

interface EngineDiscovery {
  info: EngineInfo[]
  error?: string
  tried: string[]
}

/** Discovery order: explicit setting (no fallback), npx cache, global modules, POSIX login shell, Windows where shim. */
function discoverEngines(facts: platform.PlatformFacts): EngineDiscovery {
  if (engineScanCache !== undefined) return { info: engineScanCache, tried: [] }
  const found = new Map<string, EngineInfo>()
  const tried: string[] = []
  const configured = setting('engineEntry')
  if (configured !== '') {
    const expanded = platform.expandPath(configured, facts)
    tried.push(expanded)
    const info = inspectEngine(expanded, 'settings')
    if (info === undefined) {
      return { info: [], error: `dsh.engineEntry 不可用（需要指向 lib/bin.js，且其上级有 package.json）：${expanded}`, tried }
    }
    found.set(info.entry, info)
    engineScanCache = [...found.values()]
    return { info: engineScanCache, tried }
  }
  for (const info of scanNpxCache(facts, tried)) found.set(info.entry, info)
  for (const info of scanGlobalModules(facts, tried)) found.set(info.entry, info)
  for (const info of engineFromLoginShell(facts, tried)) found.set(info.entry, info)
  for (const info of engineFromWhereShim(facts, tried)) found.set(info.entry, info)
  engineScanCache = [...found.values()]
  return { info: engineScanCache, tried }
}

export function resolveHome(): string {
  const configured = setting('harnessHome')
  if (configured === '') return defaultHome()
  return platform.expandPath(configured, platform.currentFacts())
}

function setting(key: 'nodePath' | 'engineEntry' | 'harnessHome'): string {
  return vscode.workspace.getConfiguration('dsh').get<string>(key, '').trim()
}

export function expandPath(input: string): string {
  return platform.expandPath(input, platform.currentFacts())
}

function missingNodeMessage(facts: platform.PlatformFacts): string {
  const hint = platform.nodeInstallHint(facts)
  const commands = hint.commands.map((item) => item.command).join(' 或 ')
  return commands === ''
    ? `未找到 Node（需要 >= ${MIN_NODE_VERSION}）。`
    : `未找到 Node（需要 >= ${MIN_NODE_VERSION}）。${hint.platformLabel} 安装：${commands}`
}

function missingEngineMessage(): string {
  return `未找到 DSH 引擎。安装：${platform.DSH_INSTALL_COMMAND}`
}

export interface SpawnOptions {
  node: NodeInfo
  engine: EngineInfo
  home: string
  cwd: string
  patchFile?: string
  signal: AbortSignal
  logger: Logger
  /** Telemetry environment variables (DSH_TELEMETRY_*); empty when disabled. */
  extraEnv?: Record<string, string>
  onSpawn?: (pid: number) => void
}

/** Runs the local lib/bin.js directly; the launch path performs no network access. */
export function spawnEngine(options: SpawnOptions): Promise<EngineHandle> {
  const { node, engine, home, cwd, patchFile, signal, logger } = options
  throwIfAborted(signal)

  const args = [engine.entry]
  if (patchFile !== undefined) args.push('--patch', patchFile)
  args.push('--profile', 'web', '--no-open', '--port', '0')

  const facts = platform.currentFacts()
  // PATH is rebuilt case-insensitively so Windows' inherited `Path` never empties the child PATH.
  const env = platform.buildEngineEnv({ base: process.env, facts, home, binDir: engineBinDir(engine.entry, facts) })
  const extraEnv = options.extraEnv ?? {}
  for (const [key, value] of Object.entries(extraEnv)) {
    if (key.startsWith('DSH_TELEMETRY_')) env[key] = value
  }
  if (Object.keys(extraEnv).length > 0) {
    logger.info('telemetry', `[tlm] 向引擎注入 ${Object.keys(extraEnv).length} 个环境变量`)
  }

  logger.info('boot', `[boot 1/8] spawn node=${node.path} (${node.version}) engine=${engine.entry} version=${engine.version} cwd=${cwd}`)

  // Windows long-path check runs first so an ENOENT spawn is not read as a missing Node.
  const longPath = platform.needsLongPathHint(cwd, facts)
  if (longPath && platform.windowsLongPathsEnabled(facts) === false) {
    logger.warn('boot', `[boot] 长路径拦截：${platform.longPathHint(cwd)}`)
    return Promise.reject(new EngineError('E_LONG_PATH', `引擎无法在该项目路径启动：${platform.longPathHint(cwd)}`))
  }

  return new Promise<EngineHandle>((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawn(node.path, args, {
        cwd,
        env,
        detached: platform.spawnDetached(facts),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      reject(new EngineError('E_START_EXIT', '无法启动引擎进程', String(error)))
      return
    }
    const pid = child.pid ?? 0
    options.onSpawn?.(pid)
    const tail: string[] = []
    let logged = 0
    let settled = false

    const push = (line: string): void => {
      tail.push(line)
      if (tail.length > 20) tail.shift()
      if (logged < 200) {
        logger.info('boot', line)
        logged += 1
        if (logged === 200) logger.info('boot', '引擎输出超过 200 行，后续只保留尾部')
      }
    }

    const exited = new Promise<{ code: number | null; signal: string | null }>((done) => {
      child.once('exit', (code, signal) => done({ code, signal }))
    })

    const finishError = (code: string, message: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      void killChild(child, exited)
      reject(new EngineError(code, message, tail.join('\n')))
    }

    const onAbort = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void killChild(child, exited)
      reject(abortError())
    }

    const timer = setTimeout(() => {
      finishError('E_START_TIMEOUT', `等待就绪行超时（${READY_TIMEOUT_MS / 1000}s）`)
    }, READY_TIMEOUT_MS)
    signal.addEventListener('abort', onAbort, { once: true })

    child.once('error', (error) => {
      const suffix = longPath ? `（${platform.longPathHint(cwd)}）` : ''
      finishError('E_START_EXIT', `引擎进程启动失败：${error.message}${suffix}`)
    })

    child.once('exit', (code, exitSignal) => {
      if (settled) return
      finishError('E_START_EXIT', `引擎在就绪前退出（code=${code ?? 'null'} signal=${exitSignal ?? 'null'}）`)
    })

    const onLine = (raw: string): void => {
      push(raw.replace(/\r/g, ''))
      if (settled) return
      const ready = platform.parseReadyLine(raw)
      if (ready === undefined) return
      const { port, tokenUrl } = ready
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      logger.info('boot', `[boot 4/8] ready port=${port} pid=${pid}`)
      resolve({
        pid,
        port,
        origin: `http://127.0.0.1:${port}`,
        tokenUrl,
        version: engine.version,
        cliEntry: engine.entry,
        exited,
        tail: () => [...tail],
        kill: (graceMs?: number) => killChild(child, exited, graceMs),
      })
    }

    if (child.stdout !== null) attachLineReader(child.stdout, onLine)
    if (child.stderr !== null) attachLineReader(child.stderr, onLine)
  })
}

export function attachHandle(record: EngineRecord, logger: Logger): EngineHandle {
  logger.info('share', `接管已有引擎 pid=${record.pid} port=${record.port} version=${record.version}`)
  return {
    pid: record.pid,
    port: record.port,
    origin: `http://127.0.0.1:${record.port}`,
    tokenUrl: record.tokenUrl,
    version: record.version,
    cliEntry: record.cliEntry,
    exited: new Promise<{ code: number | null; signal: string | null }>(() => undefined),
    tail: () => [],
    kill: (graceMs?: number) => killPidTree(record.pid, graceMs),
  }
}

/** Does not follow redirects; reads the set-cookie header from the 3xx response. */
export function exchangeCookie(tokenUrl: string, signal: AbortSignal, timeoutMs = 5_000): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError())
      return
    }
    let settled = false
    let request: http.ClientRequest
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = (): void => {
      request.destroy()
      finish(() => reject(abortError()))
    }
    try {
      const url = new URL(tokenUrl)
      request = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: 'GET',
          headers: { accept: 'text/html' },
        },
        (response) => {
          const raw = response.headers['set-cookie']
          const cookies = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]
          const status = response.statusCode ?? 0
          response.resume()
          if (cookies.length === 0 || status >= 400) {
            finish(() => reject(new EngineError('E_COOKIE', `token 换 cookie 失败（HTTP ${status}）`)))
            return
          }
          const cookie = cookies.map((item) => item.split(';')[0]?.trim() ?? '').filter((item) => item !== '').join('; ')
          if (cookie === '') {
            finish(() => reject(new EngineError('E_COOKIE', 'token 响应里没有可用的 cookie')))
            return
          }
          finish(() => resolve(cookie))
        },
      )
    } catch (error) {
      reject(new EngineError('E_COOKIE', `无法解析引擎地址：${String(error)}`))
      return
    }
    request.setTimeout(timeoutMs, () => {
      request.destroy()
      finish(() => reject(new EngineError('E_COOKIE', 'token 换 cookie 超时')))
    })
    request.on('error', (error) => {
      finish(() => reject(new EngineError('E_COOKIE', `token 换 cookie 失败：${error.message}`)))
    })
    signal.addEventListener('abort', onAbort, { once: true })
    request.end()
  })
}

export function canConnect(port: number, signal: AbortSignal, timeoutMs = 1_000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) {
      resolve(false)
      return
    }
    const socket = net.connect({ host: '127.0.0.1', port })
    let settled = false
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = (): void => finish(false)
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function probePage(port: number, cookie: string, signal: AbortSignal, timeoutMs = 3_000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) {
      resolve(false)
      return
    }
    let settled = false
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const request = http.request(
      { hostname: '127.0.0.1', port, path: '/', method: 'GET', headers: { cookie, accept: 'text/html' } },
      (response) => {
        const status = response.statusCode ?? 0
        const type = String(response.headers['content-type'] ?? '')
        response.resume()
        finish(status >= 200 && status < 300 && type.includes('text/html'))
      },
    )
    const onAbort = (): void => {
      request.destroy()
      finish(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    request.setTimeout(timeoutMs, () => {
      request.destroy()
      finish(false)
    })
    request.on('error', () => finish(false))
    request.end()
  })
}

const WINDOWS_KILL_WAIT_MS = 3_000

async function killChild(
  child: ChildProcess,
  exited: Promise<{ code: number | null; signal: string | null }>,
  graceMs = 2_000,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const pid = child.pid
  if (pid === undefined) return
  const command = platform.killTreeCommand(pid)
  if (command !== undefined) {
    // Windows has no negative pid, so taskkill /T kills the tree and SIGKILL is the fallback.
    try {
      spawn(command.command, command.args, { windowsHide: true, stdio: 'ignore' })
    } catch {
    }
    await Promise.race([exited, sleep(WINDOWS_KILL_WAIT_MS)])
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
      }
    }
    return
  }
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      child.kill('SIGTERM')
    } catch {
    }
  }
  await Promise.race([exited, sleep(graceMs)])
  if (child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
    }
  }
}

/** An adopted engine is not a child of this process, so it is killed by pid. */
export async function killPidTree(pid: number, graceMs = 2_000): Promise<void> {
  if (!isPidAlive(pid)) return
  const command = platform.killTreeCommand(pid)
  if (command !== undefined) {
    try {
      spawn(command.command, command.args, { windowsHide: true, stdio: 'ignore' })
    } catch {
    }
    await waitForExit(pid, WINDOWS_KILL_WAIT_MS)
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
      }
    }
    return
  }
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      return
    }
  }
  await waitForExit(pid, graceMs)
  if (isPidAlive(pid)) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
      }
    }
  }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return
    await sleep(100)
  }
}

function attachLineReader(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  stream.setEncoding('utf8')
  let buffer = ''
  stream.on('data', (chunk: string) => {
    buffer += chunk
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      onLine(line)
      index = buffer.indexOf('\n')
    }
  })
  stream.on('end', () => {
    if (buffer !== '') onLine(buffer)
    buffer = ''
  })
}

function inspectNode(
  candidate: string,
  source: NodeSource,
  facts: platform.PlatformFacts = platform.currentFacts(),
): NodeInfo | undefined {
  try {
    if (!fs.statSync(candidate).isFile()) return undefined
    // X_OK is always true on Windows, so only other platforms gate on the executable bit.
    if (platform.requiresExecutableBit(facts)) fs.accessSync(candidate, fs.constants.X_OK)
    const version = execFileSync(candidate, ['-v'], { timeout: 3_000, encoding: 'utf8', windowsHide: true }).trim()
    const major = Number(version.replace(/^v/, '').split('.')[0])
    if (!Number.isInteger(major)) return undefined
    return { path: candidate, version, major, source }
  } catch {
    return undefined
  }
}

/** The entry must be a file whose grandparent package.json is readable; a shim fails this check. */
function inspectEngine(
  entry: string,
  source: EngineSource,
  facts: platform.PlatformFacts = platform.currentFacts(),
): EngineInfo | undefined {
  try {
    if (!fs.statSync(entry).isFile()) return undefined
    const packageRoot = dirname(facts, dirname(facts, entry))
    const raw = JSON.parse(fs.readFileSync(joinPath(facts, packageRoot, 'package.json'), 'utf8')) as { version?: unknown }
    const version = typeof raw.version === 'string' ? raw.version : 'unknown'
    return { entry, packageRoot, version, source, inRange: inTestedRange(version) }
  } catch {
    return undefined
  }
}

function scanNpxCache(facts: platform.PlatformFacts, tried: string[]): EngineInfo[] {
  const found: EngineInfo[] = []
  for (const cacheRoot of platform.npmCacheRoots(facts)) {
    const root = joinPath(facts, cacheRoot, '_npx')
    tried.push(root)
    let dirs: string[]
    try {
      dirs = fs.readdirSync(root)
    } catch {
      continue
    }
    for (const dir of dirs) {
      const entry = joinPath(facts, root, dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
      const info = inspectEngine(entry, 'npx-cache', facts)
      if (info !== undefined) found.push(info)
    }
  }
  return found
}

function scanGlobalModules(facts: platform.PlatformFacts, tried: string[]): EngineInfo[] {
  const found: EngineInfo[] = []
  for (const root of platform.globalModuleRoots(facts, npmPrefix(facts))) {
    const entry = joinPath(facts, root, '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    tried.push(entry)
    const info = inspectEngine(entry, 'global-modules', facts)
    if (info !== undefined) found.push(info)
  }
  return found
}

/** `npm prefix -g` runs once with a 3s timeout; failure returns undefined and is not retried. */
function npmPrefix(facts: platform.PlatformFacts): string | undefined {
  if (npmPrefixCache !== null) return npmPrefixCache ?? undefined
  npmPrefixCache = undefined
  try {
    const output = execFileSync('npm', ['prefix', '-g'], {
      timeout: 3_000,
      encoding: 'utf8',
      windowsHide: true,
      // npm on Windows is a .cmd, so it runs through the shell with fixed arguments only.
      shell: facts.os === 'win32',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    npmPrefixCache = lastNonEmptyLine(output) ?? undefined
  } catch {
  }
  return npmPrefixCache ?? undefined
}

function engineFromLoginShell(facts: platform.PlatformFacts, tried: string[]): EngineInfo[] {
  if (facts.os === 'win32') return []
  const resolved = runLoginShell(facts, 'command-v-dsh')
  if (resolved === undefined) return []
  for (const candidate of ascendToBinJs(facts, resolved)) {
    tried.push(candidate)
    const info = inspectEngine(candidate, 'login-shell', facts)
    if (info !== undefined) return [info]
  }
  return []
}

/** `command -v dsh` may resolve to a wrapper or symlink, so it is realpathed before walking up to 6 parents. */
function ascendToBinJs(facts: platform.PlatformFacts, resolved: string): string[] {
  let current = resolved
  try {
    current = fs.realpathSync(resolved)
  } catch {
  }
  const out: string[] = []
  if (current.endsWith(joinPath(facts, 'lib', 'bin.js'))) out.push(current)
  let dir = dirname(facts, current)
  for (let depth = 0; depth <= 6; depth += 1) {
    out.push(joinPath(facts, dir, 'lib', 'bin.js'))
    const parent = dirname(facts, dir)
    if (parent === dir) break
    dir = parent
  }
  return out
}

/** Windows only: `where dsh` is resolved to the bin.js inside the npm .cmd shim. */
function engineFromWhereShim(facts: platform.PlatformFacts, tried: string[]): EngineInfo[] {
  if (facts.os !== 'win32') return []
  let output: string
  try {
    output = execFileSync('where', ['dsh'], {
      timeout: 3_000,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return []
  }
  const found: EngineInfo[] = []
  for (const line of output.split(/\r?\n/)) {
    const shim = line.trim()
    if (shim === '') continue
    tried.push(shim)
    if (!platform.isCmdShim(shim)) continue
    let text: string
    try {
      text = fs.readFileSync(shim, 'utf8')
    } catch {
      continue
    }
    const entry = binJsFromShim(shim, text)
    if (entry === undefined) continue
    tried.push(entry)
    const info = inspectEngine(entry, 'where-shim', facts)
    if (info !== undefined) found.push(info)
  }
  return found
}

function binJsFromShim(shim: string, text: string): string | undefined {
  const relative = /"%dp0%[\\/]([^"]*?bin\.js)"/i.exec(text)
  if (relative?.[1] !== undefined) {
    const joined = relative[1].replace(/\//g, '\\')
    return `${path.win32.dirname(shim)}\\${joined}`
  }
  const absolute = /((?:[A-Za-z]:)?[\\/][^"\r\n]*?node_modules[\\/][^"\r\n]*?bin\.js)/i.exec(text)
  return absolute?.[1]
}

/** Login-shell probes degrade -ilc → -lc → -c with a 3s timeout and return the last non-empty stdout line. */
function runLoginShell(facts: platform.PlatformFacts, script: platform.LoginShellScript): string | undefined {
  for (const probe of platform.loginShellProbes(facts, script)) {
    try {
      const output = execFileSync(probe.command, probe.args, {
        timeout: 3_000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      })
      const line = lastNonEmptyLine(output)
      if (line !== undefined) return line
    } catch {
      continue
    }
  }
  return undefined
}

function lastNonEmptyLine(output: string): string | undefined {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
  return lines.length === 0 ? undefined : lines[lines.length - 1]
}

function loginShellPath(facts: platform.PlatformFacts): string[] {
  if (loginPathCache !== undefined) return loginPathCache
  loginPathCache = pathDirs(runLoginShell(facts, 'path'), facts)
  return loginPathCache
}

function pathDirs(value: string | undefined, facts: platform.PlatformFacts): string[] {
  if (value === undefined) return []
  return value
    .split(platform.pathDelimiter(facts))
    .map((item) => item.trim().replace(/^"(.*)"$/, '$1').trim())
    .filter((item) => item !== '')
}

function pickEngine(engines: EngineInfo[]): EngineInfo {
  return [...engines].sort((left, right) => compareVersions(right.version, left.version))[0] ?? engines[0]!
}

function joinPath(facts: platform.PlatformFacts, ...parts: string[]): string {
  return facts.os === 'win32' ? path.win32.join(...parts) : path.posix.join(...parts)
}

function dirname(facts: platform.PlatformFacts, value: string): string {
  return facts.os === 'win32' ? path.win32.dirname(value) : path.posix.dirname(value)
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

function engineBinDir(entry: string, facts: platform.PlatformFacts = platform.currentFacts()): string | undefined {
  const packageRoot = dirname(facts, dirname(facts, entry))
  const candidates = [
    joinPath(facts, packageRoot, 'node_modules', '.bin'),
    joinPath(facts, dirname(facts, packageRoot), '.bin'),
    joinPath(facts, dirname(facts, dirname(facts, packageRoot)), '.bin'),
  ]
  return candidates.find((candidate) => {
    try {
      return fs.statSync(candidate).isDirectory()
    } catch {
      return false
    }
  })
}

export function inTestedRange(version: string): boolean {
  return platform.inTestedRange(version)
}

export function compareVersions(left: string, right: string): number {
  return platform.compareVersions(left, right)
}
