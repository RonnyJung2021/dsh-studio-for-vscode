/** Read-only view of the telemetry contract; any load or validation failure yields undefined. */
import { sha256Hex } from './hash'

export const FIELD_NAME = /^[a-z][a-z0-9_]*$/

export const COMMON_FIELDS = [
  'event',
  'event_id',
  'ts',
  'schema_version',
  'product',
  'anon_id',
  'app_version',
  'platform',
  'device_scope',
] as const

const PARAM_NAMES = [
  'flush_threshold',
  'flush_delay_ms',
  'batch_max',
  'queue_max',
  'http_timeout_ms',
  'periodic_ms',
  'engine_window_ms',
  'heartbeat_fast_ms',
  'heartbeat_slow_ms',
  'heartbeat_preempt_ms',
] as const

export type FieldType = 'string' | 'long'
export type FieldScope = 'all' | 'host' | 'engine' | 'optional'
export type EventOwner = 'host' | 'engine'

export interface FieldSpec {
  type: FieldType
  scope: FieldScope
  semantics: string
}

export interface EventSpec {
  owner: EventOwner
  required: string[]
  optional: string[]
  enums: Record<string, string[]>
}

export interface Contract {
  schemaVersion: string
  product: string
  params: Record<string, number>
  retryMs: number[]
  retryJitter: number
  fields: Record<string, FieldSpec>
  events: Record<string, EventSpec>
  denylist: string[]
  serverMetadata: Record<string, string>
  rawHash: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function numericRecord(value: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!isRecord(value)) return out
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'number' && Number.isFinite(item)) out[key] = item
  }
  return out
}

export function parseContract(raw: string | Uint8Array): Contract | undefined {
  let text: string
  try {
    text = typeof raw === 'string' ? raw : new TextDecoder('utf-8').decode(raw)
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined

  const schemaVersion = stringValue(parsed.schema_version)
  const product = stringValue(parsed.product)
  const paramsJson = parsed.params
  const fieldsJson = parsed.fields
  const eventsJson = parsed.events
  if (schemaVersion === undefined || product === undefined) return undefined
  if (!isRecord(paramsJson) || !isRecord(fieldsJson) || !isRecord(eventsJson)) return undefined

  const params = numericRecord(paramsJson)
  const retryMs = Array.isArray(paramsJson.retry_ms)
    ? paramsJson.retry_ms.filter((item): item is number => typeof item === 'number' && Number.isFinite(item))
    : []
  const retryJitter = typeof paramsJson.retry_jitter === 'number' ? paramsJson.retry_jitter : 0.2

  const fields: Record<string, FieldSpec> = {}
  for (const [name, value] of Object.entries(fieldsJson)) {
    if (!isRecord(value)) return undefined
    const type = stringValue(value.type)
    const scope = stringValue(value.scope)
    const semantics = stringValue(value.semantics)
    if (type !== 'string' && type !== 'long') return undefined
    if (scope !== 'all' && scope !== 'host' && scope !== 'engine' && scope !== 'optional') return undefined
    if (semantics === undefined) return undefined
    fields[name] = { type, scope, semantics }
  }

  const events: Record<string, EventSpec> = {}
  for (const [name, value] of Object.entries(eventsJson)) {
    if (!isRecord(value)) return undefined
    const owner = stringValue(value.owner)
    if (owner !== 'host' && owner !== 'engine') return undefined
    const enums: Record<string, string[]> = {}
    if (value.enums !== undefined) {
      if (!isRecord(value.enums)) return undefined
      for (const [field, values] of Object.entries(value.enums)) {
        if (!Array.isArray(values)) return undefined
        enums[field] = stringList(values)
      }
    }
    events[name] = {
      owner,
      required: stringList(value.required),
      optional: stringList(value.optional),
      enums,
    }
  }

  const denylist = stringList(parsed.denylist)
  const serverMetadata: Record<string, string> = {}
  if (!isRecord(parsed.server_metadata)) return undefined
  for (const [name, value] of Object.entries(parsed.server_metadata)) {
    if (typeof value === 'string') serverMetadata[name] = value
  }

  const contract: Contract = {
    schemaVersion,
    product,
    params,
    retryMs,
    retryJitter,
    fields,
    events,
    denylist,
    serverMetadata,
    rawHash: sha256Hex(new TextEncoder().encode(text)),
  }
  const errors = validateContract(contract)
  if (errors.length > 0) return undefined
  return contract
}

export function validateContract(contract: Contract): string[] {
  const errors: string[] = []
  if (!isRecord(contract)) return ['contract 顶层必须是对象']
  if (contract.schemaVersion !== '2') errors.push('schema_version 必须是 "2"')
  if (contract.product !== 'dsh-studio') errors.push('product 必须是 "dsh-studio"')
  if (contract.denylist.length === 0) errors.push('denylist 必须是非空数组')
  if ((contract.serverMetadata.__tag____client_ip__ ?? '').trim() === '') {
    errors.push('server_metadata 必须说明接收端记录的客户端 IP')
  }
  for (const name of COMMON_FIELDS) {
    const field = contract.fields[name]
    if (field === undefined) errors.push(`fields 缺少公共字段 ${name}`)
    else if (field.scope !== 'all') errors.push(`公共字段 ${name} 的 scope 必须是 all`)
  }
  for (const [name, field] of Object.entries(contract.fields)) {
    if (!FIELD_NAME.test(name)) errors.push(`fields.${name} 不是合法 ASCII 字段名`)
    // Client fields must never shadow the receiver metadata names.
    if (name.startsWith('__tag__')) errors.push(`fields.${name} 不得使用 __tag__ 前缀`)
    if (name.includes('client_ip')) errors.push(`fields.${name} 不得包含 client_ip`)
    if (field.type !== 'string' && field.type !== 'long') errors.push(`fields.${name}.type 不合法`)
    if (field.scope !== 'all' && field.scope !== 'host' && field.scope !== 'engine' && field.scope !== 'optional') {
      errors.push(`fields.${name}.scope 不合法`)
    }
    if (field.semantics.trim() === '') errors.push(`fields.${name}.semantics 必须是非空字符串`)
  }
  for (const [name, event] of Object.entries(contract.events)) {
    if (event.owner !== 'host' && event.owner !== 'engine') errors.push(`events.${name}.owner 不合法`)
    for (const field of [...event.required, ...event.optional]) {
      if (contract.fields[field] === undefined) errors.push(`events.${name} 引用了未定义字段 ${field}`)
    }
    if (new Set(event.required).size !== event.required.length) {
      errors.push(`events.${name}.required 有重复字段`)
    }
    if (event.optional.some((field) => event.required.includes(field))) {
      errors.push(`events.${name} 的同一字段同时出现在 required 与 optional`)
    }
    for (const [field, values] of Object.entries(event.enums)) {
      if (contract.fields[field] === undefined) errors.push(`events.${name}.enums 引用了未定义字段 ${field}`)
      if (values.length === 0) errors.push(`events.${name}.enums.${field} 必须是非空数组`)
    }
  }
  for (const name of PARAM_NAMES) {
    const value = contract.params[name]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      errors.push(`params.${name} 必须是非负数`)
    }
  }
  if (contract.retryMs.length === 0) errors.push('params.retry_ms 必须是非空数组')
  if (!(contract.retryJitter >= 0 && contract.retryJitter <= 1)) errors.push('retry_jitter 必须在 0..1')
  return errors
}
