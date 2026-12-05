import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as platform from '../platform'
import { sha256Hex } from './hash'

/** Changing the salt changes every identity; host and engine must use the same value. */
export const SALT = 'dsh-studio-v1'
export const HOME_DIR_NAME = '.dsh-studio'
export const DEVICE_FILE_NAME = 'device-id'
export const INSTALL_MARKER = 'install-first-seen.txt'

const DEVICE_ID = /^[A-Za-z0-9_-]{16,128}$/

export type DeviceScope = 'shared' | 'host'

export interface Identity {
  anonId: string
  deviceScope: DeviceScope
  firstInstall: boolean
  installAgeDays: number | undefined
}

export interface IdentityInput {
  /** Fixed `~/.dsh-studio`, not the host-configured harness home. */
  sharedHomeDir: string
  privateDir: string
  now: number
  random?: (count: number) => Uint8Array
}

/** Resolves the device id from the fixed `~/.dsh-studio` path and falls back to the private dir with `device_scope = host`. */
export function resolveIdentity(input: IdentityInput): Identity | undefined {
  const random = input.random ?? ((count: number) => randomBytes(count))
  const sharedDir = path.join(input.sharedHomeDir, 'telemetry')
  const shared = safely(() => resolveFile(sharedDir, random, true))
  const fromPrivate = safely(() => resolveFile(input.privateDir, random, true))
  const deviceId = shared ?? fromPrivate
  if (deviceId === undefined) return undefined
  const deviceScope: DeviceScope = shared !== undefined ? 'shared' : 'host'

  const marker = safely(() => firstSeen(input.privateDir, input.now))
  const firstInstall = marker?.created === true
  // A missing marker only leaves the install age empty; no value is fabricated.
  const installAgeDays =
    marker?.value !== undefined && !marker.created
      ? Math.max(0, Math.floor((input.now - marker.value) / 86_400_000))
      : undefined

  return {
    anonId: `anon_${sha256Hex(`${SALT}:${deviceId}`).slice(0, 16)}`,
    deviceScope,
    firstInstall,
    installAgeDays,
  }
}

/** The fixed shared home; it does not follow the engine's home resolution. */
export function defaultSharedHome(): string {
  return path.join(os.homedir(), HOME_DIR_NAME)
}

function resolveFile(dir: string, random: (count: number) => Uint8Array, chmodDir: boolean): string | undefined {
  ensureDir(dir, chmodDir)
  const file = path.join(dir, DEVICE_FILE_NAME)
  const existing = readValid(file)
  if (existing !== undefined) return existing
  if (fs.existsSync(file)) return undefined
  return createExclusive(file, random)
}

/** A later process must re-read, never regenerate; an empty file gets the creator up to 300ms to finish. */
function readValid(file: string): string | undefined {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(file)
    } catch {
      return undefined
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 512) return undefined
    let text: string
    try {
      text = fs.readFileSync(file, 'utf8').trim()
    } catch {
      return undefined
    }
    if (DEVICE_ID.test(text)) return text
    if (text !== '') return undefined
    sleepSync(25)
  }
  return undefined
}

/** Exclusive create; an existing file is re-read and never overwritten. */
function createExclusive(file: string, random: (count: number) => Uint8Array): string | undefined {
  const bytes = random(32)
  if (bytes.length === 0) return undefined
  const id = Buffer.from(bytes).toString('hex')
  try {
    const fd = fs.openSync(file, 'wx', 0o600)
    try {
      fs.writeSync(fd, `${id}\n`)
    } finally {
      fs.closeSync(fd)
    }
    chmod(file, 0o600)
    return id
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return readValid(file)
    return undefined
  }
}

interface FirstSeen {
  value: number | undefined
  created: boolean
}

function firstSeen(privateDir: string, now: number): FirstSeen {
  ensureDir(privateDir, true)
  const marker = path.join(privateDir, INSTALL_MARKER)
  const existing = readMarker(marker)
  if (existing !== undefined && existing > 0) return { value: existing, created: false }
  try {
    const fd = fs.openSync(marker, 'wx', 0o600)
    try {
      fs.writeSync(fd, String(now))
    } finally {
      fs.closeSync(fd)
    }
    chmod(marker, 0o600)
    return { value: now, created: true }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return { value: readMarker(marker), created: false }
    }
    return { value: undefined, created: false }
  }
}

function readMarker(file: string): number | undefined {
  try {
    if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).size > 64) return undefined
    const value = Number(fs.readFileSync(file, 'utf8').trim())
    return Number.isSafeInteger(value) && value > 0 ? value : undefined
  } catch {
    return undefined
  }
}

function ensureDir(dir: string, chmodDir: boolean): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  // Only our own directories are tightened; the shared home belongs to the engine.
  if (chmodDir) chmod(dir, 0o700)
}

function chmod(target: string, mode: number): void {
  // POSIX only; Windows skips the chmod instead of pretending it worked.
  platform.applyPrivateMode(target, mode)
}

function safely<T>(fn: () => T): T | undefined {
  try {
    return fn()
  } catch {
    return undefined
  }
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // Environments without SharedArrayBuffer skip the wait.
  }
}
