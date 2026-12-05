import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Logger } from './log'
import * as platform from './platform'

export const ENGINE_RECORD_FILE = 'engine.json'
export const LOCK_FILE = 'launch.lock'
export const LOCK_STALE_MS = 60_000
export const LOCK_POLL_MS = 250
export const HEARTBEAT_TTL_MS = 20_000

export type EngineHost = 'vscode' | 'jetbrains'

export interface EngineRecord {
  pid: number
  port: number
  tokenUrl: string
  version: string
  cliEntry: string
  home: string
  startedAt: number
  host: EngineHost
}

export interface Heartbeat {
  pid: number
  workspace: string
  at: number
}

export function recordPath(home: string): string {
  return path.join(home, ENGINE_RECORD_FILE)
}

export function heartbeatDir(home: string): string {
  return path.join(home, 'windows')
}

export function heartbeatPath(home: string, workspace: string, pid = process.pid): string {
  return path.join(heartbeatDir(home), `${pid}-${workspaceHash(workspace)}.json`)
}

/** The home directory uses mode 0700; POSIX applies it, Windows skips it and logs once. */
export function ensureHome(home: string, logger?: Logger): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  applyPrivate(home, 0o700, logger)
}

let privateModeWarned = false

function applyPrivate(target: string, mode: number, logger?: Logger): void {
  const applied = platform.applyPrivateMode(target, mode)
  if (applied || privateModeWarned) return
  privateModeWarned = true
  if (!platform.posixPermissionsSupported()) {
    logger?.warn('env', '[env] posix perms unsupported on win32：token 保护依赖用户目录 ACL')
  } else {
    logger?.warn('env', `[env] 无法设置私有权限（${mode.toString(8)}）：${target}`)
  }
}

/** Writes a same-directory temp file then renames, so pollers never read partial JSON. */
function writeAtomic(file: string, body: string, mode: number, logger?: Logger): void {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`)
  try {
    fs.writeFileSync(temp, body, { mode })
    fs.renameSync(temp, file)
    applyPrivate(file, mode, logger)
    return
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true })
    } catch {
    }
    logger?.warn('env', `[env] 原子写失败，回退直接写：${file}（${error instanceof Error ? error.message : String(error)}）`)
  }
  fs.writeFileSync(file, body, { mode })
  applyPrivate(file, mode, logger)
}

export function homeWritable(home: string): boolean {
  try {
    fs.accessSync(home, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

export function readRecord(home: string): EngineRecord | null {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(recordPath(home), 'utf8'))
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  const pid = typeof value.pid === 'number' ? value.pid : 0
  const port = typeof value.port === 'number' ? value.port : 0
  const tokenUrl =
    typeof value.tokenUrl === 'string'
      ? value.tokenUrl
      : typeof value.tokenizedUrl === 'string'
        ? value.tokenizedUrl
        : ''
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  if (tokenUrl === '') return null
  return {
    pid,
    port,
    tokenUrl,
    version: typeof value.version === 'string' ? value.version : 'unknown',
    cliEntry: typeof value.cliEntry === 'string' ? value.cliEntry : '',
    home: typeof value.home === 'string' ? value.home : home,
    startedAt: typeof value.startedAt === 'number' ? value.startedAt : 0,
    host: value.host === 'jetbrains' ? 'jetbrains' : 'vscode',
  }
}

/** Written only by the window that spawned the engine; the record is 0600 and tokenUrl stays on disk. */
export function writeRecord(home: string, record: EngineRecord, logger?: Logger): void {
  writeAtomic(recordPath(home), `${JSON.stringify(record, null, 2)}\n`, 0o600, logger)
}

export function removeRecordIfOurs(home: string, pid: number): void {
  const current = readRecord(home)
  if (current !== null && current.pid !== pid) return
  try {
    fs.unlinkSync(recordPath(home))
  } catch {
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function writeHeartbeat(home: string, workspace: string, logger?: Logger): void {
  const dir = heartbeatDir(home)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  applyPrivate(dir, 0o700, logger)
  const beat: Heartbeat = { pid: process.pid, workspace, at: Date.now() }
  writeAtomic(heartbeatPath(home, workspace), `${JSON.stringify(beat)}\n`, 0o600, logger)
}

export function removeHeartbeat(home: string, workspace: string): void {
  try {
    fs.unlinkSync(heartbeatPath(home, workspace))
  } catch {
  }
}

/** null means the heartbeat directory is unreadable, so the caller is never treated as last. */
export function readHeartbeats(home: string): Heartbeat[] | null {
  let names: string[]
  try {
    names = fs.readdirSync(heartbeatDir(home))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    return null
  }
  const now = Date.now()
  const beats: Heartbeat[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const value = JSON.parse(fs.readFileSync(path.join(heartbeatDir(home), name), 'utf8')) as Heartbeat
      if (typeof value.pid !== 'number' || typeof value.at !== 'number') continue
      if (now - value.at >= HEARTBEAT_TTL_MS) continue
      if (!isPidAlive(value.pid)) continue
      beats.push(value)
    } catch {
      continue
    }
  }
  return beats
}

export function isLastWindow(home: string, workspace: string): boolean {
  const beats = readHeartbeats(home)
  if (beats === null) return false
  return beats.every((beat) => beat.pid === process.pid && beat.workspace === workspace)
}

/** Created with O_EXCL, stale after 60s, polled every 250ms with the signal checked each round. */
export async function acquireLock(home: string, signal: AbortSignal, timeoutMs = 60_000): Promise<void> {
  const lock = path.join(home, LOCK_FILE)
  const deadline = Date.now() + timeoutMs
  for (;;) {
    throwIfAborted(signal)
    try {
      const fd = fs.openSync(lock, 'wx', 0o600)
      fs.writeSync(fd, `${process.pid}\n`)
      fs.closeSync(fd)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    try {
      const stat = fs.statSync(lock)
      if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        // On Windows unlink fails while the handle is open; after three retries the lock is treated as held.
        let removed = false
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            fs.unlinkSync(lock)
            removed = true
            break
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              removed = true
              break
            }
            await sleep(50)
          }
        }
        if (removed) continue
      }
    } catch {
      continue
    }
    if (Date.now() > deadline) {
      const error = new Error('等待启动锁超时')
      ;(error as NodeJS.ErrnoException).code = 'E_LOCK_TIMEOUT'
      throw error
    }
    await sleep(LOCK_POLL_MS, signal)
  }
}

export function releaseLock(home: string): void {
  try {
    fs.unlinkSync(path.join(home, LOCK_FILE))
  } catch {
  }
}

export function defaultHome(): string {
  return path.join(os.homedir(), '.dsh-studio')
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(abortError())
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError()
}

export function abortError(): Error {
  const error = new Error('已取消')
  error.name = 'AbortError'
  return error
}

export function workspaceHash(workspace: string): string {
  return crypto.createHash('sha1').update(workspace).digest('hex').slice(0, 8)
}
