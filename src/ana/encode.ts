/** Canonical wire encoder, byte-identical to the reference and engine encoders: keys sorted, empty values dropped. */
import type { Contract } from './contract'
import { FIELD_NAME } from './contract'
import { hashSession } from './hash'

/** Per-row identity and environment; host fields are filled by the host only, engine fields by the engine only. */
export interface RowContext {
  anonId: string
  deviceScope: string
  appVersion: string
  platform: string
  host?: string
  windowId?: string
  hostVersion?: string
  osVersion?: string
  osArch?: string
  launcherHost?: string
  engineVersion?: string
  enginePid?: number
  engineStartedAt?: number
  locale?: string
}

const OFFICIAL_PROVIDERS = new Set(['deepseek-official', 'deepseek-account'])
const STACK_DIGEST = /([^/\\\s()]+:\d+:\d+)/

/** Any value as a wire string; null, undefined and the empty string mean "not applicable". */
export function wireValue(value: unknown, label = 'value'): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value === '' ? undefined : value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${label} 不是有限数字`)
    return String(value)
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  throw new Error(`${label} 只能是字符串、数字、布尔或空值`)
}

export function canonical(values: Record<string, unknown>): string {
  const keys = Object.keys(values).sort()
  const parts: string[] = []
  for (const key of keys) {
    const text = wireValue(values[key], key)
    if (text === undefined) continue
    if (!FIELD_NAME.test(key)) throw new Error(`字段名不合法：${key}`)
    parts.push(`${JSON.stringify(key)}:${JSON.stringify(text)}`)
  }
  return `{${parts.join(',')}}`
}

/** One wire row: explicit fields win over context values, and fields outside the contract throw. */
export function encode(
  contract: Contract,
  context: RowContext,
  event: string,
  ts: number,
  eventId: string,
  fields: Record<string, unknown>,
): string {
  const spec = contract.events[event]
  if (spec === undefined) throw new Error(`unknown event: ${event}`)
  const row: Record<string, unknown> = {
    event,
    event_id: eventId,
    ts,
    schema_version: contract.schemaVersion,
    product: contract.product,
    anon_id: context.anonId,
    app_version: context.appVersion,
    platform: context.platform,
    device_scope: context.deviceScope,
  }
  if (spec.owner === 'host') {
    row.host = context.host
    row.window_id = context.windowId
    row.host_version = context.hostVersion
    row.os_version = context.osVersion
    row.os_arch = context.osArch
  } else {
    row.launcher_host = context.launcherHost
    row.engine_version = context.engineVersion
  }
  // Engine instance fields apply to both owners: a host row describes the engine it is connected to.
  row.engine_pid = context.enginePid
  row.engine_started_at = context.engineStartedAt

  for (const [name, value] of Object.entries(fields)) {
    if (name === 'event' || name === 'event_id' || name === 'ts') {
      throw new Error(`field ${name} is reserved`)
    }
    if (contract.fields[name] === undefined) throw new Error(`field ${name} is not in the contract`)
    row[name] = value
  }
  return canonical(row)
}

export function addField(line: string, name: string, value: string): string {
  if (!FIELD_NAME.test(name)) return line
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return line
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return line
  const map: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(parsed)) {
    if (typeof item === 'string') map[key] = item
  }
  map[name] = value
  try {
    return canonical(map)
  } catch {
    return line
  }
}

/** Official providers keep their exact id; any other provider is reported as `custom`, so user-defined names never leave the device. */
export function normalizeProvider(raw: string | null | undefined): { provider: string; providerKind: string } {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '') return { provider: 'unknown', providerKind: 'unknown' }
  if (OFFICIAL_PROVIDERS.has(text)) return { provider: text, providerKind: 'official' }
  return { provider: 'custom', providerKind: 'custom' }
}

/** Narrows arbitrary text to `file:line:col`; callers must not write stack_digest directly. */
export function sanitizeStackDigest(text: string | null | undefined): string | undefined {
  if (typeof text !== 'string' || text.trim() === '') return undefined
  const matched = STACK_DIGEST.exec(text)
  if (matched === null) return undefined
  return matched[1]?.slice(0, 200)
}

export function stackDigestOf(error: unknown): string | undefined {
  if (error instanceof Error) {
    return sanitizeStackDigest(`${error.name}: ${error.message}\n${error.stack ?? ''}`)
  }
  return sanitizeStackDigest(String(error))
}

export { hashSession }
