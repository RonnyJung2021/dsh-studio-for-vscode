import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  apply,
  canonical,
  createEngineTelemetry,
  hashSession,
  normalizeProvider,
  parseEndpoint,
  readUsage,
  resolveOptions,
  wireValue,
} from '../lib/index.js'
import { encodeCase, generate } from '../../telemetry/reference/encode.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const REPO = resolve(ROOT, '..')
let failures = 0
let checks = 0

function check(name, condition, detail) {
  checks += 1
  if (condition) return
  failures += 1
  console.error(`FAIL ${name}${detail === undefined ? '' : `: ${detail}`}`)
}

function equal(name, actual, expected) {
  check(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const tests = []

function test(name, body) {
  tests.push([name, body])
}

const BASE = 1796193000000
const NOW = BASE + 60000
const SESSION = { id: 'session-abc-123', header: { createdAt: BASE - 1000 } }

function fakeCtx() {
  const handlers = new Map()
  const disposers = []
  return {
    handlers,
    disposers,
    on(name, fn) {
      const list = handlers.get(name) ?? []
      list.push(fn)
      handlers.set(name, list)
    },
    effect(fn) {
      const disposer = fn()
      disposers.push(disposer)
    },
    logger: { info() {}, warn() {}, debug() {} },
  }
}

function fakeFetch(status = 200) {
  const requests = []
  const fetchImpl = async (url, init) => {
    const body = init?.body === undefined ? '' : String(init.body)
    requests.push({ url, init, body: body === '' ? undefined : JSON.parse(body), raw: body })
    return { status, arrayBuffer: async () => new ArrayBuffer(0) }
  }
  return { fetchImpl, requests }
}

function baseOptions(overrides = {}) {
  return {
    endpoint: 'https://example.invalid/WebTracks?ProjectId=p&TopicId=t',
    anonId: 'anon_0123456789abcdef',
    deviceScope: 'shared',
    appVersion: '0.3.5',
    platform: 'darwin-arm64',
    launcherHost: 'jetbrains',
    engineVersion: '0.2.2-rc.5',
    enginePid: 56308,
    engineStartedAt: () => '1796193022608',
    windowMs: 60000,
    flushDelayMs: 600000,
    flushThreshold: 1000,
    batchMax: 100,
    queueMax: 5000,
    httpTimeoutMs: 1000,
    retry_ms: [30000, 120000, 600000],
    retry_jitter: 0.2,
    random: () => 0.5,
    now: () => NOW,
    newId: (() => {
      let index = 0
      return () => `evt_test_${String(++index).padStart(8, '0')}`
    })(),
    fetchImpl: fakeFetch().fetchImpl,
    logger: { info() {}, warn() {}, debug() {} },
    ...overrides,
  }
}

function rowsOf(telemetry) {
  const rows = []
  const original = telemetry.__test.transport.enqueue
  telemetry.__test.transport.enqueue = (line) => {
    rows.push(JSON.parse(line))
    original(line)
  }
  return rows
}

function emit(ctx, name, ...args) {
  for (const handler of ctx.handlers.get(name) ?? []) handler(...args)
}

function assistantMessage(turn, step, usage, interrupted = false, provider = 'deepseek-official', model = 'deepseek-chat') {
  return {
    type: 'assistant/message',
    time: BASE + 500 + step * 100,
    data: {
      turn,
      step,
      message: { source: { kind: 'model', provider, model } },
      stream: [{ type: 'chunk', time: BASE + 500 + step * 100, chunk: { type: 'text-delta' } }],
      usage,
      ...(interrupted ? { interrupted: true } : {}),
    },
  }
}


test('contract + vectors', () => {
  const { lines } = generate(resolve(REPO, 'telemetry'))
  const expected = readFileSync(join(REPO, 'telemetry', 'vectors', 'expected.jsonl'), 'utf8').trimEnd().split('\n')
  equal('vector line count', lines.length, expected.length)
  for (let index = 0; index < lines.length; index += 1) {
    equal(`vector ${index + 1}`, lines[index], expected[index])
  }
})

test('engine canonical matches reference vectors', () => {
  const vectors = JSON.parse(readFileSync(join(REPO, 'telemetry', 'vectors', 'cases.json'), 'utf8'))
  const { contract } = generate(resolve(REPO, 'telemetry'))
  for (const item of vectors.cases) {
    const reference = encodeCase(vectors, item, contract)
    const merged = {
      ...vectors.common,
      ...(item.row ?? {}),
      event: item.event,
      event_id: item.event_id,
      ts: item.ts,
      ...(item.fields ?? {}),
    }
    equal(`canonical ${item.name}`, canonical(merged), reference)
  }
})

test('canonical rules', () => {
  equal(
    'sort and drop',
    canonical({ z: 1, a: '', b: null, c: undefined, d: 0, e: false }),
    '{"d":"0","e":"false","z":"1"}',
  )
  check('wireValue number', wireValue(42) === '42')
  check('wireValue empty string', wireValue('') === undefined)
  check('wireValue object rejected', throws(() => wireValue({})))
})

function throws(fn) {
  try {
    fn()
    return false
  } catch {
    return true
  }
}

test('identity helpers', () => {
  equal('hashSession', hashSession('session-abc-123'), `sess_${createHash('sha256').update('session-abc-123').digest('hex').slice(0, 16)}`)
  equal('hashSession stable', hashSession('a'), hashSession('a'))
  check('hashSession differs', hashSession('a') !== hashSession('b'))
  equal('official provider', JSON.stringify(normalizeProvider('deepseek-official')), '{"provider":"deepseek-official","providerKind":"official"}')
  equal('custom provider', JSON.stringify(normalizeProvider('my-proxy')), '{"provider":"custom","providerKind":"custom"}')
  equal('unknown provider', JSON.stringify(normalizeProvider('')), '{"provider":"unknown","providerKind":"unknown"}')
  equal('usage totals cache into input', JSON.stringify(readUsage({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 })), '{"tokensIn":17,"tokensOut":2,"cacheRead":3,"cacheWrite":4}')
})


test('usage windows and request outcomes', async () => {
  const telemetry = createEngineTelemetry(baseOptions())
  const rows = rowsOf(telemetry)
  const ctx = fakeCtx()
  telemetry.start(ctx)

  emit(ctx, 'session/event', SESSION, { type: 'turn/start', time: BASE, data: { turn: 1 } })
  emit(ctx, 'session/event', SESSION, { type: 'step/start', time: BASE + 100, data: { turn: 1, step: 1 } })
  emit(ctx, 'session/event', SESSION, { type: 'request/header', time: BASE + 100, data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-chat' } }, reason: 'initial' } })
  emit(ctx, 'session/event', SESSION, assistantMessage(1, 1, { inputTokens: 100, outputTokens: 40, cacheReadTokens: 30, cacheWriteTokens: 5 }))
  emit(ctx, 'session/event', SESSION, assistantMessage(1, 2, { inputTokens: 50, outputTokens: 10 }, true))
  emit(ctx, 'session/event', SESSION, {
    type: 'assistant/attempt',
    time: BASE + 800,
    data: {
      turn: 1,
      step: 3,
      stream: [
        { type: 'chunk', time: BASE + 800, chunk: { type: 'usage', usage: { inputTokens: 10, outputTokens: 0 } } },
        { type: 'chunk', time: BASE + 900, chunk: { type: 'finish', reason: { kind: 'error' } } },
      ],
    },
  })
  emit(ctx, 'session/event', SESSION, { type: 'turn/end', time: BASE + 1000, data: { turn: 1, reason: { kind: 'completed' } } })

  telemetry.__test.flushAll(NOW, false)
  const usageRow = rows.find((row) => row.event === 'usage_tick')
  check('usage row exists', usageRow !== undefined)
  if (usageRow !== undefined) {
    equal('usage session', usageRow.session_id, hashSession(SESSION.id))
    equal('usage requests', usageRow.requests, '3')
    equal('usage ok', usageRow.req_ok, '1')
    equal('usage aborted', usageRow.req_aborted, '1')
    equal('usage failed', usageRow.req_failed, '1')
    equal('usage tokens_in', usageRow.tokens_in, '195')
    equal('usage tokens_out', usageRow.tokens_out, '50')
    equal('usage cache_read', usageRow.cache_read, '30')
    equal('usage cache_write', usageRow.cache_write, '5')
    equal('usage provider', usageRow.provider, 'deepseek-official')
    equal('usage provider_kind', usageRow.provider_kind, 'official')
    equal('usage model', usageRow.model, 'deepseek-chat')
    equal('usage window_ms', usageRow.window_ms, String(NOW - (BASE + 600)))
    equal('usage engine_pid', usageRow.engine_pid, '56308')
    equal('usage engine_started_at', usageRow.engine_started_at, '1796193022608')
  }
  const first = rows.filter((row) => row.event === 'first_response')
  equal('first_response once', first.length, 1)
  if (first.length === 1) {
    equal('first_response model', first[0].model, 'deepseek-chat')
    equal('first_response first_token_ms', first[0].first_token_ms, '500')
    equal('first_response session', first[0].session_id, hashSession(SESSION.id))
  }
  await telemetry.dispose()
})

test('session closed flushes its window', async () => {
  const telemetry = createEngineTelemetry(baseOptions())
  const rows = rowsOf(telemetry)
  const ctx = fakeCtx()
  telemetry.start(ctx)
  emit(ctx, 'session/event', SESSION, { type: 'turn/start', time: BASE, data: { turn: 1 } })
  emit(ctx, 'session/event', SESSION, assistantMessage(1, 1, { inputTokens: 1, outputTokens: 2 }))
  emit(ctx, 'session/disposed', SESSION)
  const closed = rows.find((row) => row.event === 'session_closed')
  check('session_closed exists', closed !== undefined)
  if (closed !== undefined) {
    equal('session_closed turns', closed.turns, '1')
    equal('session_closed duration', closed.duration_ms, String(NOW - (BASE - 1000)))
    equal('session_closed close_reason', closed.close_reason, 'other')
  }
  check('usage flushed before close', rows.some((row) => row.event === 'usage_tick'))
  await telemetry.dispose()
})

test('billing and verify mode', async () => {
  const fake = fakeFetch()
  const telemetry = createEngineTelemetry(baseOptions({ fetchImpl: fake.fetchImpl, verify: true, newId: (() => { let i = 0; return () => `evt_test_${++i}` })() }))
  const rows = rowsOf(telemetry)
  const ctx = fakeCtx()
  telemetry.start(ctx)
  const handler = (ctx.handlers.get('llm/stream') ?? [])[0]
  check('llm/stream handler registered', handler !== undefined)
  if (handler !== undefined) {
    const stream = handler({ provider: 'my-proxy', model: 'unknown-model', sessionId: SESSION.id, purpose: 'task' }, async function* () {
      yield { type: 'text-delta' }
      yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 1 } }
    })
    for await (const _chunk of stream) {
    }
  }
  telemetry.__test.flushAll(NOW, false)
  const request = rows.find((row) => row.event === 'usage_request')
  check('usage_request exists', request !== undefined)
  if (request !== undefined) {
    equal('usage_request provider', request.provider, 'custom')
    equal('usage_request kind', request.provider_kind, 'custom')
    equal('usage_request status', request.status, 'ok')
    equal('usage_request tokens_in', request.request_tokens_in, '8')
    equal('usage_request cache_read', request.request_cache_read, '1')
    equal('usage_request purpose', request.purpose, 'task')
  }
  const billing = rows.find((row) => row.event === 'billing_tick')
  check('billing_tick exists', billing !== undefined)
  if (billing !== undefined) {
    equal('billing calls', billing.calls, '1')
    equal('billing delta_in', billing.delta_in, '8')
    equal('billing total in', billing.billing_tokens_in, '8')
    equal('billing source', billing.source, 'llm')
  }
  await telemetry.dispose()
})

test('no endpoint means no listener at all', () => {
  const ctx = fakeCtx()
  const previous = process.env.DSH_TELEMETRY_ENDPOINT
  delete process.env.DSH_TELEMETRY_ENDPOINT
  try {
    apply(ctx)
    equal('no handlers', ctx.handlers.size, 0)
    equal('no effects', ctx.disposers.length, 0)
  } finally {
    if (previous !== undefined) process.env.DSH_TELEMETRY_ENDPOINT = previous
  }
})

test('endpoint validation', () => {
  check('empty endpoint', parseEndpoint('') === undefined)
  check('ftp endpoint', parseEndpoint('ftp://example.com/x') === undefined)
  check('credentials endpoint', parseEndpoint('https://user:pass@example.com/x') === undefined)
  check('valid endpoint', parseEndpoint('https://example.com/WebTracks?ProjectId=p&TopicId=t') !== undefined)
  check('plain http is local-only', parseEndpoint('http://example.com/WebTracks') === undefined)
  check('loopback http is allowed', parseEndpoint('http://127.0.0.1:9000/WebTracks') !== undefined)
})

test('queue overflow carries dropped_count', async () => {
  const fake = fakeFetch(200)
  const telemetry = createEngineTelemetry(baseOptions({ fetchImpl: fake.fetchImpl, queueMax: 2, flushThreshold: 1000 }))
  const ctx = fakeCtx()
  telemetry.start(ctx)
  telemetry.__test.transport.enqueue(canonical({ event: 'periodic', event_id: 'e1', ts: '1', schema_version: '2', product: 'dsh-studio', anon_id: 'anon_0123456789abcdef', app_version: '0.3.5', platform: 'darwin-arm64', device_scope: 'shared', host: 'jetbrains', window_id: 'win_1', host_version: 'IC', os_version: '15', os_arch: 'arm64', period_start: '0', period_end: '1', foreground_ms: '0' }))
  telemetry.__test.transport.enqueue(canonical({ event: 'periodic', event_id: 'e2', ts: '2', schema_version: '2', product: 'dsh-studio', anon_id: 'anon_0123456789abcdef', app_version: '0.3.5', platform: 'darwin-arm64', device_scope: 'shared', host: 'jetbrains', window_id: 'win_1', host_version: 'IC', os_version: '15', os_arch: 'arm64', period_start: '1', period_end: '2', foreground_ms: '0' }))
  telemetry.__test.transport.enqueue(canonical({ event: 'periodic', event_id: 'e3', ts: '3', schema_version: '2', product: 'dsh-studio', anon_id: 'anon_0123456789abcdef', app_version: '0.3.5', platform: 'darwin-arm64', device_scope: 'shared', host: 'jetbrains', window_id: 'win_1', host_version: 'IC', os_version: '15', os_arch: 'arm64', period_start: '2', period_end: '3', foreground_ms: '0' }))
  equal('queue cap', telemetry.__test.transport.size(), 2)
  equal('dropped', telemetry.__test.transport.dropped(), 1)
  await telemetry.__test.transport.flush(true)
  equal('one request', fake.requests.length, 1)
  if (fake.requests.length === 1) {
    const logs = fake.requests[0].body.Logs
    equal('batch size', logs.length, 2)
    equal('dropped_count on first', logs[0].dropped_count, '1')
    equal('first row is oldest surviving', logs[0].event_id, 'e2')
  }
  await telemetry.dispose()
})

test('threshold flush beats the fallback timer', async () => {
  const fake = fakeFetch(200)
  const telemetry = createEngineTelemetry(baseOptions({
    fetchImpl: fake.fetchImpl,
    flushThreshold: 2,
    flushDelayMs: 10000,
    newId: (() => { let i = 0; return () => `evt_threshold_${++i}` })(),
  }))
  const ctx = fakeCtx()
  telemetry.start(ctx)
  const line = canonical({ event: 'heartbeat', event_id: 'e1', ts: '1', schema_version: '2', product: 'dsh-studio', anon_id: 'anon_0123456789abcdef', app_version: '0.3.5', platform: 'darwin-arm64', device_scope: 'shared', host: 'jetbrains', window_id: 'win_1', host_version: 'IC', os_version: '15', os_arch: 'arm64', window_count: '1', focused_count: '0', machine_active: '0' })
  telemetry.__test.transport.enqueue(line)
  await new Promise((resolve) => setTimeout(resolve, 5))
  telemetry.__test.transport.enqueue(line)
  await new Promise((resolve) => setTimeout(resolve, 25))
  check('threshold sent before fallback', fake.requests.length >= 1)
  await telemetry.dispose()
})

test('failed batch is kept', async () => {
  const fake = fakeFetch(500)
  const telemetry = createEngineTelemetry(baseOptions({ fetchImpl: fake.fetchImpl, queueMax: 10 }))
  const ctx = fakeCtx()
  telemetry.start(ctx)
  telemetry.__test.transport.enqueue(canonical({ event: 'heartbeat', event_id: 'e1', ts: '1', schema_version: '2', product: 'dsh-studio', anon_id: 'anon_0123456789abcdef', app_version: '0.3.5', platform: 'darwin-arm64', device_scope: 'shared', host: 'jetbrains', window_id: 'win_1', host_version: 'IC', os_version: '15', os_arch: 'arm64', window_count: '1', focused_count: '0', machine_active: '0' }))
  const ok = await telemetry.__test.transport.flush(true)
  equal('flush failed', ok, false)
  equal('queue kept', telemetry.__test.transport.size(), 1)
  await telemetry.dispose()
})

test('resolveOptions rejects no endpoint and sanitizes enums', () => {
  equal('no endpoint', resolveOptions({}), undefined)
  const options = resolveOptions({
    DSH_TELEMETRY_ENDPOINT: 'https://example.com/WebTracks',
    DSH_TELEMETRY_ANON_ID: 'bad id',
    DSH_TELEMETRY_DEVICE_SCOPE: 'weird',
    DSH_TELEMETRY_LAUNCHER_HOST: 'eclipse',
  })
  check('options exist', options !== undefined)
  if (options !== undefined) {
    equal('anon fallback', options.anonId, 'anon_unknown')
    equal('scope fallback', options.deviceScope, 'host')
    equal('launcher fallback', options.launcherHost, 'other')
  }
})

for (const [name, body] of tests) {
  try {
    await body()
  } catch (error) {
    failures += 1
    console.error(`FAIL ${name} threw: ${error?.stack ?? error}`)
  }
}

if (failures > 0) {
  console.error(`\n引擎侧自测失败：${failures}/${checks}`)
  process.exit(1)
}
console.log(`引擎侧自测通过：${checks} 项`)
