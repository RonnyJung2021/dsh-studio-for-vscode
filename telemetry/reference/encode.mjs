// Both encoders sort keys by UTF-16 code units, stringify values, and compare whole lines.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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
]

// ASCII-only field names keep key ordering identical on both encoders.
const FIELD_NAME = /^[a-z][a-z0-9_]*$/

export function repoRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..')
}

export function loadContract(root = repoRoot()) {
  const file = join(root, 'contract.json')
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`contract: 无法解析 ${file}: ${String(error)}`)
  }
  return parsed
}

// Every violation is reported; a failing contract is never accepted.
export function validateContract(contract) {
  const errors = []
  if (contract === null || typeof contract !== 'object' || Array.isArray(contract)) {
    return ['contract 顶层必须是对象']
  }
  if (contract.schema_version !== '2') errors.push('schema_version 必须是 "2"')
  if (contract.product !== 'dsh-studio') errors.push('product 必须是 "dsh-studio"')
  if (typeof contract.params !== 'object' || contract.params === null) errors.push('params 必须是对象')
  if (typeof contract.fields !== 'object' || contract.fields === null) errors.push('fields 必须是对象')
  if (typeof contract.events !== 'object' || contract.events === null) errors.push('events 必须是对象')
  if (!Array.isArray(contract.denylist) || contract.denylist.length === 0) errors.push('denylist 必须是非空数组')
  if (typeof contract.server_metadata !== 'object' || contract.server_metadata === null) {
    errors.push('server_metadata 必须是对象')
  }
  if (errors.length > 0) return errors

  const fields = contract.fields
  for (const [name, spec] of Object.entries(fields)) {
    if (!FIELD_NAME.test(name)) errors.push(`fields.${name} 不是合法 ASCII 字段名`)
    // fields describes only what clients send; receiver metadata stays in server_metadata.
    if (name.startsWith('__tag__')) errors.push(`fields.${name} 不得使用 __tag__ 前缀`)
    if (name.includes('client_ip')) errors.push(`fields.${name} 不得包含 client_ip`)
    if (spec === null || typeof spec !== 'object') {
      errors.push(`fields.${name} 必须是对象`)
      continue
    }
    if (!['string', 'long'].includes(spec.type)) errors.push(`fields.${name}.type 不合法`)
    if (!['all', 'host', 'engine', 'optional'].includes(spec.scope)) errors.push(`fields.${name}.scope 不合法`)
    if (typeof spec.semantics !== 'string' || spec.semantics === '') errors.push(`fields.${name}.semantics 必须是非空字符串`)
  }
  for (const name of COMMON_FIELDS) {
    const spec = fields[name]
    if (spec === undefined) errors.push(`fields 缺少公共字段 ${name}`)
    else if (spec.scope !== 'all') errors.push(`公共字段 ${name} 的 scope 必须是 all`)
  }
  if (typeof contract.server_metadata.__tag____client_ip__ !== 'string' || contract.server_metadata.__tag____client_ip__ === '') {
    errors.push('server_metadata 必须说明 __tag____client_ip__')
  }

  for (const [event, spec] of Object.entries(contract.events)) {
    if (spec === null || typeof spec !== 'object') {
      errors.push(`events.${event} 必须是对象`)
      continue
    }
    if (!['host', 'engine'].includes(spec.owner)) errors.push(`events.${event}.owner 不合法`)
    for (const key of ['required', 'optional']) {
      if (!Array.isArray(spec[key])) {
        errors.push(`events.${event}.${key} 必须是数组`)
        continue
      }
      for (const field of spec[key]) {
        if (fields[field] === undefined) errors.push(`events.${event}.${key} 引用了未定义字段 ${field}`)
        if (COMMON_FIELDS.includes(field)) errors.push(`events.${event}.${key} 不应重复声明公共字段 ${field}`)
      }
    }
    if (spec.enums !== undefined) {
      if (typeof spec.enums !== 'object' || spec.enums === null) {
        errors.push(`events.${event}.enums 必须是对象`)
      } else {
        for (const [field, values] of Object.entries(spec.enums)) {
          if (fields[field] === undefined) errors.push(`events.${event}.enums 引用了未定义字段 ${field}`)
          if (!Array.isArray(values) || values.length === 0) errors.push(`events.${event}.enums.${field} 必须是非空数组`)
        }
      }
    }
  }

  for (const key of [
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
    'retry_jitter',
  ]) {
    const value = contract.params[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) errors.push(`params.${key} 必须是非负数`)
  }
  if (!Array.isArray(contract.params.retry_ms) || contract.params.retry_ms.length === 0) {
    errors.push('params.retry_ms 必须是非空数组')
  }
  return errors
}

// null, undefined and the empty string all mean "not applicable" and drop the key.
export function wireValue(value, label = 'value') {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value === '' ? undefined : value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${label} 不是有限数字`)
    return String(value)
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  throw new Error(`${label} 只能是字符串、数字、布尔或空值`)
}

export function canonical(values) {
  const keys = Object.keys(values).sort()
  const parts = []
  for (const key of keys) {
    const text = wireValue(values[key], key)
    if (text === undefined) continue
    if (!FIELD_NAME.test(key)) throw new Error(`字段名不合法：${key}`)
    parts.push(`${JSON.stringify(key)}:${JSON.stringify(text)}`)
  }
  return `{${parts.join(',')}}`
}

export function encodeCase(base, item, contract) {
  const event = item.event
  const spec = contract.events[event]
  if (spec === undefined) throw new Error(`未知事件 ${event}`)
  const merged = {
    ...base.common,
    ...base.rowDefaults,
    ...(item.row ?? {}),
    event,
    event_id: item.event_id,
    ts: item.ts,
    ...(item.fields ?? {}),
  }
  for (const key of Object.keys(merged)) {
    if (key === 'event' || key === 'event_id' || key === 'ts') continue
    if (contract.fields[key] === undefined) throw new Error(`${event} 出现契约外字段 ${key}`)
  }
  for (const key of spec.required) {
    if (wireValue(merged[key], key) === undefined) throw new Error(`${event} 缺少必填字段 ${key}`)
  }
  return canonical(merged)
}

export function readVectors(root = repoRoot()) {
  const file = join(root, 'vectors', 'cases.json')
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`vectors: 无法解析 ${file}: ${String(error)}`)
  }
  if (!Array.isArray(parsed.cases) || parsed.cases.length === 0) throw new Error('vectors.cases 必须是非空数组')
  if (typeof parsed.common !== 'object' || parsed.common === null) throw new Error('vectors.common 必须是对象')
  return parsed
}

export function generate(root = repoRoot()) {
  const contract = loadContract(root)
  const errors = validateContract(contract)
  if (errors.length > 0) throw new Error(`contract 校验失败:\n${errors.join('\n')}`)
  const vectors = readVectors(root)
  const lines = []
  const names = []
  for (const item of vectors.cases) {
    if (typeof item.name !== 'string' || item.name === '') throw new Error('每个向量必须有 name')
    lines.push(encodeCase(vectors, item, contract))
    names.push(item.name)
  }
  return { lines, names, contract, vectors }
}

function main(argv) {
  const write = argv.includes('--write')
  const root = repoRoot()
  const { lines, names } = generate(root)
  const file = join(root, 'vectors', 'expected.jsonl')
  const text = `${lines.join('\n')}\n`
  if (write) {
    writeFileSync(file, text, 'utf8')
    console.log(`telemetry: 写入 ${lines.length} 行 -> ${file}`)
    return
  }
  let current
  try {
    current = readFileSync(file, 'utf8')
  } catch {
    console.error(`telemetry: 缺少 ${file}，先跑 --write`)
    process.exit(1)
  }
  if (current !== text) {
    const expected = text.split('\n')
    const actual = current.split('\n')
    const limit = Math.max(expected.length, actual.length)
    for (let index = 0; index < limit; index += 1) {
      if (expected[index] === actual[index]) continue
      console.error(`telemetry: 第 ${index + 1} 行不一致（${names[index] ?? '超出向量数'}）`)
      console.error(`  expected: ${expected[index] ?? '<无>'}`)
      console.error(`  actual:   ${actual[index] ?? '<无>'}`)
      break
    }
    process.exit(1)
  }
  console.log(`telemetry: ${lines.length} 行与 expected.jsonl 一致`)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
