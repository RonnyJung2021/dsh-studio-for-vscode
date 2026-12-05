// Engine-side telemetry plugin: listen-only, memory-only queue, counts and enums only, no throws into engine startup.
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { arch as osArch, homedir, platform as osPlatform, release as osRelease } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const SCHEMA_VERSION = '2'
const PRODUCT = 'dsh-studio'
const OFFICIAL_PROVIDERS = new Set(['deepseek-official', 'deepseek-account'])
const FIELD_NAME = /^[a-z][a-z0-9_]*$/
const SESSION_ID = /^[A-Za-z0-9_-]{1,200}$/
const VISIBLE_CHUNKS = new Set(['text-delta', 'reasoning-delta', 'tool-call-delta'])

// Wire values are strings; null, undefined, and empty strings drop the field.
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

// Canonical row: keys sort by UTF-16 code units, empty values are dropped, values become strings.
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

// Session ids are hashed before upload; the raw id is the local session directory name.
export function hashSession(raw) {
  const text = typeof raw === 'string' ? raw : String(raw ?? '')
  return `sess_${createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)}`
}

// Official providers keep their name; every other provider becomes "custom".
export function normalizeProvider(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '') return { provider: 'unknown', providerKind: 'unknown' }
  if (OFFICIAL_PROVIDERS.has(text)) return { provider: text, providerKind: 'official' }
  return { provider: 'custom', providerKind: 'custom' }
}

// Usage counts are exclusive: input excludes cache, and wire tokens_in adds cache reads and writes.
export function readUsage(usage) {
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return undefined
  const count = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0)
  const cacheRead = count(usage.cacheReadTokens)
  const cacheWrite = count(usage.cacheWriteTokens)
  return {
    tokensIn: count(usage.inputTokens) + cacheRead + cacheWrite,
    tokensOut: count(usage.outputTokens),
    cacheRead,
    cacheWrite,
  }
}

function clip(value, max) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return undefined
  return text.length > max ? text.slice(0, max) : text
}

function safeEqual(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback
}

function platformTag() {
  const os = osPlatform() === 'darwin' ? 'darwin' : osPlatform() === 'win32' ? 'win32' : osPlatform()
  const arch = osArch() === 'aarch64' ? 'arm64' : osArch() === 'x64' ? 'x64' : osArch()
  return `${os}-${arch}`
}

// Only http(s) URLs without credentials; plain http is accepted for loopback hosts only.
export function parseEndpoint(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  let url
  try {
    url = new URL(raw.trim())
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
  if (url.username !== '' || url.password !== '') return undefined
  if (url.protocol === 'http:') {
    const host = url.hostname.toLowerCase()
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') return undefined
  }
  return url.toString()
}

function readProperty(object, path) {
  let current = object
  for (const key of path) {
    if (current === null || typeof current !== 'object') return undefined
    current = current[key]
  }
  return current
}

function engineStartedAtReader(recordPath) {
  let cached
  let cachedAt = 0
  return () => {
    const now = Date.now()
    if (cached !== undefined && now - cachedAt < 5000) return cached
    cachedAt = now
    try {
      const record = JSON.parse(readFileSync(recordPath, 'utf8'))
      if (Number(record.pid) !== process.pid) return undefined
      const startedAt = Number(record.startedAt)
      if (!Number.isSafeInteger(startedAt) || startedAt <= 0) return undefined
      cached = String(startedAt)
      return cached
    } catch {
      return undefined
    }
  }
}

function readEngineVersion(env) {
  const fromEnv = clip(env.DSH_TELEMETRY_ENGINE_VERSION, 64)
  if (fromEnv !== undefined) return fromEnv
  try {
    const entry = process.argv[1]
    if (typeof entry !== 'string' || entry === '') return undefined
    const manifest = join(dirname(dirname(resolve(entry))), 'package.json')
    const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
    return clip(parsed.version, 64)
  } catch {
    return undefined
  }
}

function backoffMs(params, attempt, random) {
  const steps = params.retry_ms
  const base = steps[Math.min(Math.max(attempt - 1, 0), steps.length - 1)]
  const jitter = params.retry_jitter
  return Math.max(0, Math.round(base * (1 - jitter + random() * jitter * 2)))
}

// Engine-side queue lives in memory only: a failed batch stays whole, a successful one is removed whole.
function createTransport(options) {
  const log = (level, message) => {
    try {
      options.logger?.[level]?.(message)
    } catch {
      // Logging must never become a new failure point.
    }
  }
  const state = {
    queue: [],
    dropped: 0,
    firstEnqueuedAt: 0,
    nextAttemptAt: 0,
    attempts: 0,
    flushing: false,
    flushTimer: undefined,
    flushDueAt: 0,
    stopped: false,
  }

  function schedule(delay) {
    if (state.stopped) return
    const now = options.now()
    // While a retry backs off, no earlier threshold or fallback may pull it forward.
    let due = now + Math.max(0, delay)
    if (state.nextAttemptAt > now) due = Math.max(due, state.nextAttemptAt)
    if (state.flushTimer !== undefined) {
      if (state.flushDueAt <= due) return
      clearTimeout(state.flushTimer)
      state.flushTimer = undefined
      state.flushDueAt = 0
    }
    state.flushDueAt = due
    state.flushTimer = setTimeout(() => {
      state.flushTimer = undefined
      state.flushDueAt = 0
      void flush()
    }, Math.max(0, due - options.now()))
    state.flushTimer.unref?.()
  }

  function enqueue(line) {
    if (state.stopped) return
    if (state.queue.length >= options.queueMax) {
      state.queue.shift()
      state.dropped += 1
    }
    state.queue.push(line)
    if (state.firstEnqueuedAt === 0) state.firstEnqueuedAt = options.now()
    if (state.queue.length >= options.flushThreshold) schedule(0)
    else schedule(options.flushDelayMs)
  }

  function decorate(firstLine) {
    if (state.dropped <= 0) return firstLine
    try {
      const row = JSON.parse(firstLine)
      row.dropped_count = String(state.dropped)
      return canonical(row)
    } catch {
      return firstLine
    }
  }

  async function post(lines, timeoutMs) {
    const logs = lines.map((line) => JSON.parse(line))
    const body = JSON.stringify({ Logs: logs })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      const response = await options.fetchImpl(options.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-tls-bodyrawsize': String(Buffer.byteLength(body, 'utf8')),
        },
        body,
        redirect: 'error',
        signal: controller.signal,
      })
      try {
        await response.body?.cancel?.()
      } catch {
      }
      return response.status === 200
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  async function flush(force = false, budgetMs = 0) {
    if (state.stopped || state.flushing) return false
    if (state.queue.length === 0) return true
    const now = options.now()
    if (!force && now < state.nextAttemptAt) {
      schedule(state.nextAttemptAt - now)
      return false
    }
    state.flushing = true
    const startedAt = now
    let ok = true
    try {
      while (state.queue.length > 0) {
        const batch = state.queue.slice(0, options.batchMax)
        const first = decorate(batch[0])
        const lines = [first, ...batch.slice(1)]
        const timeout = budgetMs > 0
          ? Math.max(200, Math.min(options.httpTimeoutMs, budgetMs - (options.now() - startedAt)))
          : options.httpTimeoutMs
        ok = await post(lines, timeout)
        if (!ok) {
          state.attempts += 1
          state.nextAttemptAt = options.now() + backoffMs(options, state.attempts, options.random)
          log('warn', `[tlm] flush failed n=${batch.length}; will retry`)
          break
        }
        state.queue.splice(0, batch.length)
        state.dropped = 0
        state.attempts = 0
        state.nextAttemptAt = 0
        log('debug', `[tlm] flush ok n=${batch.length}`)
        if (budgetMs > 0 && options.now() - startedAt >= budgetMs) break
        if (state.queue.length === 0) break
      }
    } finally {
      state.flushing = false
      if (state.stopped) return ok
      if (state.queue.length === 0) {
        state.firstEnqueuedAt = 0
      } else if (ok) {
        state.firstEnqueuedAt = options.now()
        schedule(state.queue.length >= options.flushThreshold ? 0 : options.flushDelayMs)
      } else {
        schedule(Math.max(0, state.nextAttemptAt - options.now()))
      }
    }
    return ok
  }

  async function flushFinal(timeoutMs) {
    const deadline = options.now() + timeoutMs
    while (state.queue.length > 0 && options.now() < deadline) {
      const ok = await flush(true, Math.max(200, deadline - options.now()))
      if (!ok) break
    }
    return state.queue.length === 0
  }

  function dispose() {
    state.stopped = true
    if (state.flushTimer !== undefined) clearTimeout(state.flushTimer)
    state.flushTimer = undefined
    state.flushDueAt = 0
  }

  return {
    enqueue,
    flush,
    flushFinal,
    dispose,
    size: () => state.queue.length,
    dropped: () => state.dropped,
  }
}

export function createEngineTelemetry(options) {
  const now = options.now ?? (() => Date.now())
  const newId = options.newId ?? (() => `evt_${randomUUID().replace(/-/g, '')}`)
  const safeLog = (level, message) => {
    try {
      options.logger?.[level]?.(message)
    } catch {
    }
  }
  const transport = createTransport(options)
  const usage = new Map()
  const billing = new Map()
  const sessions = new Map()
  const closed = new Set()
  let stopped = false
  let windowTimer

  function engineRow(event, ts, eventId) {
    const row = {
      event,
      event_id: eventId,
      ts: String(ts),
      schema_version: SCHEMA_VERSION,
      product: PRODUCT,
      anon_id: options.anonId,
      app_version: options.appVersion,
      platform: options.platform,
      device_scope: options.deviceScope,
      launcher_host: options.launcherHost,
      engine_pid: String(options.enginePid),
    }
    if (options.engineVersion !== undefined) row.engine_version = options.engineVersion
    const startedAt = options.engineStartedAt?.()
    if (startedAt !== undefined) row.engine_started_at = startedAt
    return row
  }

  function emit(row) {
    try {
      transport.enqueue(canonical(row))
    } catch (error) {
      safeLog('debug', `[tlm] drop a malformed row: ${String(error).slice(0, 120)}`)
    }
  }

  function sessionState(session) {
    const key = String(session?.id ?? '')
    if (key === '') return undefined
    let state = sessions.get(key)
    if (state === undefined) {
      state = {
        createdAt: Number(session?.header?.createdAt) || now(),
        turns: new Map(),
        turnCount: 0,
        lastProvider: undefined,
        lastKind: 'unknown',
        lastModel: 'unknown',
        stepStartAt: undefined,
        firstResponseSent: false,
      }
      sessions.set(key, state)
    }
    return state
  }

  function usageEntry(sessionId, provider, providerKind, model, at) {
    const key = `${sessionId}\u0000${provider}\u0000${providerKind}\u0000${model}`
    let entry = usage.get(key)
    if (entry === undefined) {
      entry = {
        sessionId,
        provider,
        providerKind,
        model,
        tokensIn: 0,
        tokensOut: 0,
        cacheRead: 0,
        cacheWrite: 0,
        requests: 0,
        ok: 0,
        failed: 0,
        aborted: 0,
        firstAt: at,
      }
      usage.set(key, entry)
    }
    return entry
  }

  function recordCall(sessionId, provider, providerKind, model, usageValue, outcome, at) {
    if (sessionId === '') return
    const entry = usageEntry(sessionId, provider, providerKind, model, at)
    entry.requests += 1
    if (outcome === 'ok') entry.ok += 1
    else if (outcome === 'aborted') entry.aborted += 1
    else entry.failed += 1
    if (usageValue !== undefined) {
      entry.tokensIn += usageValue.tokensIn
      entry.tokensOut += usageValue.tokensOut
      entry.cacheRead += usageValue.cacheRead
      entry.cacheWrite += usageValue.cacheWrite
    }
  }

  function emitUsage(entry, ts) {
    const row = engineRow('usage_tick', ts, newId())
    row.session_id = hashSession(entry.sessionId)
    row.provider = entry.provider
    row.provider_kind = entry.providerKind
    row.model = entry.model
    row.tokens_in = String(entry.tokensIn)
    row.tokens_out = String(entry.tokensOut)
    row.cache_read = String(entry.cacheRead)
    row.cache_write = String(entry.cacheWrite)
    row.requests = String(entry.requests)
    if (entry.ok > 0) row.req_ok = String(entry.ok)
    if (entry.failed > 0) row.req_failed = String(entry.failed)
    if (entry.aborted > 0) row.req_aborted = String(entry.aborted)
    row.window_ms = String(Math.max(0, ts - entry.firstAt))
    emit(row)
  }

  function flushUsage(ts, sessionId) {
    for (const [key, entry] of usage) {
      if (sessionId !== undefined && entry.sessionId !== sessionId) continue
      usage.delete(key)
      emitUsage(entry, ts)
    }
  }

  function billingEntry(provider, providerKind, model) {
    const key = model
    let entry = billing.get(key)
    if (entry === undefined) {
      entry = {
        provider,
        providerKind,
        model,
        tokensIn: 0,
        tokensOut: 0,
        cacheRead: 0,
        cacheWrite: 0,
        calls: 0,
        reportedIn: 0,
        reportedOut: 0,
        reportedCalls: 0,
      }
      billing.set(key, entry)
    }
    return entry
  }

  function flushBilling(ts) {
    for (const entry of billing.values()) {
      if (entry.calls <= entry.reportedCalls) continue
      const row = engineRow('billing_tick', ts, newId())
      row.model = entry.model
      row.provider = entry.provider
      row.provider_kind = entry.providerKind
      row.billing_tokens_in = String(entry.tokensIn)
      row.billing_tokens_out = String(entry.tokensOut)
      row.billing_cache_read = String(entry.cacheRead)
      row.billing_cache_write = String(entry.cacheWrite)
      row.calls = String(entry.calls)
      row.delta_in = String(entry.tokensIn - entry.reportedIn)
      row.delta_out = String(entry.tokensOut - entry.reportedOut)
      row.delta_calls = String(entry.calls - entry.reportedCalls)
      row.source = 'llm'
      entry.reportedIn = entry.tokensIn
      entry.reportedOut = entry.tokensOut
      entry.reportedCalls = entry.calls
      emit(row)
    }
  }

  function firstTokenTime(stream) {
    if (!Array.isArray(stream)) return undefined
    let first
    for (const record of stream) {
      if (record === null || typeof record !== 'object') continue
      let at
      if (record.type === 'chunk') at = record.time
      else if (typeof record.type === 'string' && record.type.endsWith('-chunks')) at = record.time0
      if (typeof at !== 'number' || !Number.isFinite(at)) continue
      if (first === undefined || at < first) first = at
    }
    return first
  }

  function emitFirstResponse(session, state, model, provider, kind, event) {
    if (state.firstResponseSent) return
    state.firstResponseSent = true
    const row = engineRow('first_response', event.time, newId())
    row.session_id = hashSession(session.id)
    row.model = model
    if (provider !== undefined) row.provider = provider
    if (kind !== undefined) row.provider_kind = kind
    const firstAt = firstTokenTime(event.data?.stream)
    const stepStart = state.stepStartAt
    let firstTokenMs = 0
    if (firstAt !== undefined && stepStart !== undefined) {
      firstTokenMs = Math.max(0, Math.round(firstAt - stepStart))
    }
    row.first_token_ms = String(firstTokenMs)
    const createdAt = Number(session?.header?.createdAt)
    if (Number.isFinite(createdAt) && createdAt > 0) {
      row.time_since_create_ms = String(Math.max(0, Math.round(event.time - createdAt)))
    }
    emit(row)
  }

  function onRequestHeader(state, event) {
    const config = readProperty(event, ['data', 'header', 'config'])
    const normalized = normalizeProvider(config?.provider)
    if (normalized.provider !== 'unknown') {
      state.lastProvider = normalized.provider
      state.lastKind = normalized.providerKind
    }
    const model = clip(config?.model, 128)
    if (model !== undefined) state.lastModel = model
  }

  function onAssistantMessage(session, state, event) {
    const source = readProperty(event, ['data', 'message', 'source'])
    const normalized = normalizeProvider(clip(source?.provider, 128) ?? state.lastProvider)
    const model = clip(source?.model, 128) ?? state.lastModel
    const provider = normalized.provider
    const kind = normalized.providerKind
    state.lastProvider = provider
    state.lastKind = kind
    state.lastModel = model
    const outcome = event.data?.interrupted === true ? 'aborted' : 'ok'
    recordCall(String(session.id), provider, kind, model, readUsage(event.data?.usage), outcome, event.time)
    const turn = Number(event.data?.turn)
    if (Number.isSafeInteger(turn)) {
      const turnState = state.turns.get(turn)
      if (turnState !== undefined) turnState.assistant = true
    }
    emitFirstResponse(session, state, model, provider, kind, event)
  }

  function onAssistantAttempt(session, state, event) {
    const stream = event.data?.stream
    let usageValue
    let outcome = 'failed'
    if (Array.isArray(stream)) {
      for (const record of stream) {
        if (record?.type !== 'chunk') continue
        const chunk = record.chunk
        if (chunk?.type === 'usage') usageValue = readUsage(chunk.usage)
        if (chunk?.type === 'finish' && chunk.reason?.kind === 'aborted') outcome = 'aborted'
      }
    }
    recordCall(String(session.id), state.lastProvider ?? 'unknown', state.lastKind, state.lastModel, usageValue, outcome, event.time)
    const turn = Number(event.data?.turn)
    if (Number.isSafeInteger(turn)) {
      const turnState = state.turns.get(turn)
      if (turnState !== undefined) turnState.assistant = true
    }
  }

  function onTurnEnd(session, state, event) {
    const turn = Number(event.data?.turn)
    if (!Number.isSafeInteger(turn)) return
    const turnState = state.turns.get(turn)
    state.turns.delete(turn)
    if (turnState === undefined || turnState.assistant || turnState.steps <= 0) return
    const kind = event.data?.reason?.kind
    let outcome
    if (kind === 'error') outcome = 'failed'
    else if (kind === 'aborted' || kind === 'interrupted') outcome = 'aborted'
    else return
    recordCall(String(session.id), state.lastProvider ?? 'unknown', state.lastKind, state.lastModel, undefined, outcome, event.time)
  }

  function onSessionEvent(session, event) {
    if (stopped || event === null || typeof event !== 'object') return
    const state = sessionState(session)
    if (state === undefined) return
    switch (event.type) {
      case 'turn/start': {
        const turn = Number(event.data?.turn)
        if (Number.isSafeInteger(turn)) {
          state.turnCount += 1
          state.turns.set(turn, { steps: 0, assistant: false })
        }
        break
      }
      case 'step/start': {
        state.stepStartAt = event.time
        const turn = Number(event.data?.turn)
        if (Number.isSafeInteger(turn)) {
          const turnState = state.turns.get(turn)
          if (turnState !== undefined) turnState.steps += 1
        }
        break
      }
      case 'request/header':
        onRequestHeader(state, event)
        break
      case 'assistant/message':
        onAssistantMessage(session, state, event)
        break
      case 'assistant/attempt':
        onAssistantAttempt(session, state, event)
        break
      case 'turn/end':
        onTurnEnd(session, state, event)
        break
      default:
        break
    }
  }

  function onSessionDisposed(session) {
    if (stopped) return
    const key = String(session?.id ?? '')
    if (key === '' || closed.has(key)) return
    closed.add(key)
    const state = sessions.get(key)
    const ts = now()
    flushUsage(ts, key)
    const row = engineRow('session_closed', ts, newId())
    row.session_id = hashSession(key)
    const createdAt = Number(session?.header?.createdAt)
    row.duration_ms = String(Number.isFinite(createdAt) && createdAt > 0 ? Math.max(0, Math.round(ts - createdAt)) : 0)
    row.turns = String(state?.turnCount ?? 0)
    row.close_reason = 'other'
    emit(row)
    sessions.delete(key)
  }

  function onLlmStream(optionsArg, next) {
    if (stopped) return next()
    let inner
    try {
      inner = next()
    } catch (error) {
      settleLlm(optionsArg, undefined, 'failed', now(), undefined)
      throw error
    }
    return observeStream(inner, optionsArg)
  }

  async function* observeStream(inner, llmOptions) {
    const startedAt = now()
    let usageValue
    let firstTokenAt
    let status = 'ok'
    try {
      for await (const chunk of inner) {
        if (chunk?.type === 'usage') usageValue = readUsage(chunk.usage)
        else if (firstTokenAt === undefined && VISIBLE_CHUNKS.has(chunk?.type)) firstTokenAt = now()
        yield chunk
      }
    } catch (error) {
      status = llmOptions?.signal?.aborted === true || error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
        ? 'aborted'
        : 'failed'
      throw error
    } finally {
      settleLlm(llmOptions, usageValue, status, startedAt, firstTokenAt)
    }
  }

  function settleLlm(llmOptions, usageValue, status, startedAt, firstTokenAt) {
    if (stopped) return
    try {
      const normalized = normalizeProvider(llmOptions?.provider)
      const model = clip(llmOptions?.model, 128) ?? 'unknown'
      const entry = billingEntry(normalized.provider, normalized.providerKind, model)
      entry.calls += 1
      if (usageValue !== undefined) {
        entry.tokensIn += usageValue.tokensIn
        entry.tokensOut += usageValue.tokensOut
        entry.cacheRead += usageValue.cacheRead
        entry.cacheWrite += usageValue.cacheWrite
      }
      if (options.verify && usageValue !== undefined) {
        const row = engineRow('usage_request', now(), newId())
        const sessionId = llmOptions?.sessionId
        if (typeof sessionId === 'string' && SESSION_ID.test(sessionId)) row.session_id = hashSession(sessionId)
        row.model = model
        row.provider = normalized.provider
        row.provider_kind = normalized.providerKind
        const purpose = clip(llmOptions?.purpose, 32)
        if (purpose !== undefined) row.purpose = purpose
        row.request_tokens_in = String(usageValue.tokensIn)
        row.request_tokens_out = String(usageValue.tokensOut)
        row.request_cache_read = String(usageValue.cacheRead)
        row.request_cache_write = String(usageValue.cacheWrite)
        row.request_duration_ms = String(Math.max(0, Math.round(now() - startedAt)))
        if (firstTokenAt !== undefined) row.first_token_ms = String(Math.max(0, Math.round(firstTokenAt - startedAt)))
        row.status = status
        emit(row)
      }
    } catch (error) {
      safeLog('debug', `[tlm] settle failed: ${String(error).slice(0, 120)}`)
    }
  }

  function flushAll(ts, includeSessions) {
    flushUsage(ts)
    flushBilling(ts)
    if (includeSessions) {
      for (const [key, state] of sessions) {
        if (closed.has(key)) continue
        closed.add(key)
        const row = engineRow('session_closed', ts, newId())
        row.session_id = hashSession(key)
        const createdAt = state.createdAt
        row.duration_ms = String(Math.max(0, Math.round(ts - createdAt)))
        row.turns = String(state.turnCount)
        row.close_reason = 'other'
        emit(row)
      }
      sessions.clear()
    }
  }

  async function dispose() {
    if (stopped) return
    stopped = true
    if (windowTimer !== undefined) clearInterval(windowTimer)
    windowTimer = undefined
    try {
      flushAll(now(), true)
    } catch (error) {
      safeLog('debug', `[tlm] final flush failed: ${String(error).slice(0, 120)}`)
    }
    const sent = await transport.flushFinal(1500)
    transport.dispose()
    safeLog(sent ? 'info' : 'warn', sent ? '[tlm] stopped, queue drained' : '[tlm] stopped, queue not fully drained')
  }

  function start(ctx) {
    const tick = () => {
      try {
        const ts = now()
        flushUsage(ts)
        flushBilling(ts)
      } catch (error) {
        safeLog('debug', `[tlm] window tick failed: ${String(error).slice(0, 120)}`)
      }
    }
    windowTimer = setInterval(tick, options.windowMs)
    windowTimer.unref?.()
    ctx.on('session/event', (session, event) => {
      try {
        onSessionEvent(session, event)
      } catch (error) {
        safeLog('debug', `[tlm] session event ignored: ${String(error).slice(0, 120)}`)
      }
    })
    ctx.on('session/disposed', (session) => {
      try {
        onSessionDisposed(session)
      } catch (error) {
        safeLog('debug', `[tlm] session dispose ignored: ${String(error).slice(0, 120)}`)
      }
    })
    ctx.on('llm/stream', (llmOptions, next) => onLlmStream(llmOptions, next))
    ctx.effect(() => () => dispose())
    safeLog('info', `[tlm] enabled launcher=${options.launcherHost} window=${options.windowMs}ms`)
  }

  return {
    start,
    dispose,
    __test: {
      onSessionEvent,
      onSessionDisposed,
      onLlmStream,
      flushAll,
      transport,
      usage,
      billing,
      sessions,
    },
  }
}

// Returns undefined without a usable endpoint; apply() then registers nothing.
export function resolveOptions(env = process.env, overrides = {}) {
  const endpoint = parseEndpoint(env.DSH_TELEMETRY_ENDPOINT)
  if (endpoint === undefined) return undefined
  const fetchImpl = overrides.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') return undefined
  const anonId = /^anon_[A-Za-z0-9_-]{1,64}$/.test(env.DSH_TELEMETRY_ANON_ID ?? '')
    ? env.DSH_TELEMETRY_ANON_ID
    : 'anon_unknown'
  const home = env.DSH_HOME ?? join(homedir(), '.dsh-studio')
  const recordPath = overrideOr(overrides.engineRecordPath, join(home, 'engine.json'))
  return {
    endpoint,
    anonId,
    deviceScope: safeEqual(env.DSH_TELEMETRY_DEVICE_SCOPE, ['shared', 'host'], 'host'),
    appVersion: clip(env.DSH_TELEMETRY_APP_VERSION, 64) ?? 'unknown',
    platform: clip(env.DSH_TELEMETRY_PLATFORM, 64) ?? platformTag(),
    launcherHost: safeEqual(env.DSH_TELEMETRY_LAUNCHER_HOST, ['vscode', 'jetbrains'], 'other'),
    osVersion: clip(env.DSH_TELEMETRY_OS_VERSION, 64),
    osArch: clip(env.DSH_TELEMETRY_OS_ARCH, 32) ?? (osArch() === 'aarch64' ? 'arm64' : osArch()),
    engineVersion: readEngineVersion(env),
    verify: env.DSH_TELEMETRY_VERIFY === '1',
    enginePid: overrides.enginePid ?? process.pid,
    engineStartedAt: overrides.engineStartedAt ?? engineStartedAtReader(recordPath),
    windowMs: positive(overrides.windowMs, 60000),
    flushDelayMs: positive(overrides.flushDelayMs, 60000),
    flushThreshold: positive(overrides.flushThreshold, 20),
    batchMax: positive(overrides.batchMax, 100),
    queueMax: positive(overrides.queueMax, 5000),
    httpTimeoutMs: positive(overrides.httpTimeoutMs, 10000),
    retry_ms: [30000, 120000, 600000],
    retry_jitter: 0.2,
    random: overrides.random ?? Math.random,
    now: overrides.now ?? (() => Date.now()),
    newId: overrides.newId,
    fetchImpl,
    logger: overrides.logger,
    ...overrides,
    endpoint,
    anonId,
  }
}

function overrideOr(value, fallback) {
  return value ?? fallback
}

function positive(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

export function apply(ctx, config) {
  let telemetry
  try {
    const options = resolveOptions(process.env, config ?? {})
    if (options === undefined) return
    telemetry = createEngineTelemetry(options)
    telemetry.start(ctx)
  } catch (error) {
    try {
      void telemetry?.dispose?.()
    } catch {
    }
    try {
      ctx?.logger?.warn?.(`[tlm] disabled after an internal error: ${String(error).slice(0, 160)}`)
    } catch {
    }
  }
}

export default { name: 'dsh-studio-telemetry-backend', apply }
