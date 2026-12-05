#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const work = mkdtempSync(join(tmpdir(), 'dsh-tlm-test-'))
const bundle = join(work, 'ana.mjs')
const overlayBundle = join(work, 'overlay.mjs')

let passed = 0
let failed = 0
const failures = []

function equal(name, actual, expected) {
  if (Object.is(actual, expected)) {
    passed += 1
    return true
  }
  failed += 1
  failures.push(`${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  return false
}

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1
    return true
  }
  failed += 1
  failures.push(`${name}${detail === '' ? '' : `: ${detail}`}`)
  return false
}

async function section(name, fn) {
  if (process.env.TELEMETRY_TEST_VERBOSE === '1') console.error(`[section] ${name} ...`)
  try {
    await fn()
  } catch (error) {
    failed += 1
    failures.push(`${name} 抛异常：${error instanceof Error ? error.stack : String(error)}`)
  }
  if (process.env.TELEMETRY_TEST_VERBOSE === '1') console.error(`[section] ${name} done`)
}

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const sleepTick = () => new Promise((resolve) => setTimeout(resolve, 0))

function expectedRows() {
  return readFileSync(join(ROOT, 'telemetry', 'vectors', 'expected.jsonl'), 'utf8').trimEnd().split('\n')
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function fixedRandom(fill) {
  return (count) => new Uint8Array(count).fill(fill)
}

function recorder() {
  const calls = []
  let status = 200
  return {
    calls,
    setStatus(next) {
      status = next
    },
    async post(endpoint, body, timeoutMs) {
      calls.push({ endpoint, body, timeoutMs })
      return status
    },
    last() {
      return calls[calls.length - 1]
    },
    reset() {
      calls.length = 0
    },
  }
}

function params(overrides = {}) {
  return {
    flushThreshold: 3,
    flushDelayMs: 1_000,
    batchMax: 2,
    queueMax: 3,
    httpTimeoutMs: 1_000,
    retryMs: [30_000, 120_000, 600_000],
    retryJitter: 0.2,
    periodicMs: 60_000,
    heartbeatFastMs: 180_000,
    heartbeatSlowMs: 360_000,
    heartbeatPreemptMs: 270_000,
    ...overrides,
  }
}

function queueFile(dir) {
  return join(dir, 'queue-test.json')
}

function hostContext(overrides = {}) {
  return {
    anonId: 'anon_0123456789abcdef',
    deviceScope: 'shared',
    appVersion: '0.1.7',
    platform: 'darwin-arm64',
    host: 'vscode',
    windowId: 'win_test0123456789',
    hostVersion: '1.90.0',
    osVersion: '23.1.0',
    osArch: 'arm64',
    launcherHost: 'vscode',
    locale: 'zh-cn',
    ...overrides,
  }
}

function makeController(ana, contract, http, clock, context = hostContext()) {
  const transport = new ana.Transport({
    endpoint: 'https://example.invalid/WebTracks',
    http,
    params: params(),
    clock,
    random: () => 0.5,
  })
  let id = 0
  const controller = new ana.Controller({
    contract,
    baseContext: context,
    transport,
    clock,
    newEventId: () => `evt_test_${String(++id).padStart(4, '0')}`,
  })
  return { transport, controller }
}

async function drainRows(http, transport) {
  await sleepTick()
  await transport.maybeFlush(true)
  const rows = []
  for (const call of http.calls) {
    for (const line of JSON.parse(call.body).Logs) rows.push(typeof line === 'string' ? JSON.parse(line) : line)
  }
  http.reset()
  return rows
}

// Every row is self-describing: all values are strings and required fields are present.
function assertRowShape(contract, name, row) {
  const spec = contract.events[row.event]
  check(`${name}: 契约里登记了 ${row.event}`, spec !== undefined)
  for (const [key, value] of Object.entries(row)) {
    check(`${name}: ${key} 是字符串`, typeof value === 'string', `got ${typeof value}`)
    check(`${name}: ${key} 非空`, value !== '', '空串应丢键')
  }
  for (const field of spec?.required ?? []) {
    check(`${name}: 必填 ${field}`, Object.prototype.hasOwnProperty.call(row, field))
  }
  check(`${name}: 不含接收端元数据`, !Object.keys(row).some((key) => key.includes('client_ip') || key.startsWith('__tag__')))
  equal(`${name}: schema_version`, row.schema_version, '2')
  equal(`${name}: product`, row.product, 'dsh-studio')
  equal(`${name}: anon_id`, row.anon_id, 'anon_0123456789abcdef')
}

async function main() {
  await esbuild.build({
    entryPoints: [join(ROOT, 'src', 'ana', 'index.ts')],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node18',
    logLevel: 'silent',
    define: { __TELEMETRY_ENDPOINT__: JSON.stringify('') },
  })
  await esbuild.build({
    entryPoints: [join(ROOT, 'src', 'overlay.ts')],
    outfile: overlayBundle,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node18',
    logLevel: 'silent',
  })
  const ana = await import(pathToFileURL(bundle).href)
  const overlay = await import(pathToFileURL(overlayBundle).href)
  const contract = ana.parseContract(readFileSync(join(ROOT, 'telemetry', 'contract.json')))
  check('契约可解析且通过校验', contract !== undefined)
  if (contract === undefined) throw new Error('契约不可用，后续用例无法继续')

  await section('contract', async () => {
    equal('schema_version', contract.schemaVersion, '2')
    equal('product', contract.product, 'dsh-studio')
    check('denylist 非空', contract.denylist.length > 0)
    check('server_metadata 记录了 client ip', typeof contract.serverMetadata.__tag____client_ip__ === 'string')
    check('fields 没有 __tag__ 前缀', Object.keys(contract.fields).every((name) => !name.startsWith('__tag__')))
    check('fields 没有 client_ip', Object.keys(contract.fields).every((name) => !name.includes('client_ip')))
    equal('validateContract 无错误', ana.validateContract(contract).length, 0)

    const broken = structuredClone(contract)
    broken.fields.__tag____client_ip__ = { type: 'string', scope: 'optional', semantics: 'x' }
    broken.fields.client_ip = { type: 'string', scope: 'optional', semantics: 'x' }
    check('分区校验拦截 __tag__ / client_ip', ana.validateContract(broken).length >= 2)

    const broken2 = structuredClone(contract)
    delete broken2.fields.anon_id
    broken2.events.app_launch.required.push('not_a_field')
    broken2.params.flush_threshold = -1
    check('缺公共字段/引用未定义字段/负参数都被拦截', ana.validateContract(broken2).length >= 3)

    const broken3 = structuredClone(contract)
    broken3.fields.anon_id.scope = 'host'
    check('公共字段 scope 必须是 all', ana.validateContract(broken3).some((error) => error.includes('anon_id')))

    check(
      '解析非法 JSON 返回 undefined',
      ana.parseContract('{"schema_version":"2"}') === undefined,
    )
    equal('构建端点未注入时为空', ana.buildEndpoint(), '')

    try {
      execFileSync(process.execPath, [join(ROOT, 'telemetry', 'reference', 'encode.mjs')], {
        cwd: ROOT,
        stdio: 'pipe',
      })
      passed += 1
    } catch (error) {
      failed += 1
      failures.push(`expected.jsonl 与向量不一致：${String(error.stderr ?? error.message).trim()}`)
    }
  })

  await section('vectors', async () => {
    const vectors = readJson(join(ROOT, 'telemetry', 'vectors', 'cases.json'))
    const expected = expectedRows()
    equal('向量条数与 expected.jsonl 一致', vectors.cases.length, expected.length)
    const common = vectors.common
    for (let index = 0; index < vectors.cases.length; index += 1) {
      const item = vectors.cases[index]
      const row = item.row ?? {}
      const context = {
        anonId: common.anon_id,
        deviceScope: common.device_scope,
        appVersion: common.app_version,
        platform: common.platform,
        host: row.host,
        windowId: row.window_id,
        hostVersion: row.host_version,
        osVersion: row.os_version,
        osArch: row.os_arch,
        launcherHost: row.launcher_host,
        engineVersion: row.engine_version,
        enginePid: row.engine_pid,
        engineStartedAt: row.engine_started_at,
      }
      let line
      try {
        line = ana.encode(contract, context, item.event, item.ts, item.event_id, item.fields ?? {})
      } catch (error) {
        check(`向量 ${item.name} 可编码`, false, String(error))
        continue
      }
      if (line !== expected[index]) {
        const a = JSON.parse(line)
        const b = JSON.parse(expected[index])
        const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
        const first = keys.find((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]))
        check(
          `向量 ${item.name} 逐字节相等`,
          false,
          `第一处不同 ${first}: TS=${JSON.stringify(a[first])} reference=${JSON.stringify(b[first])}`,
        )
      } else {
        passed += 1
      }
      assertRowShape(contract, `向量 ${item.name}`, JSON.parse(line))
    }
    // Engine rows never carry window_id; host rows never carry launcher_host.
    const engineCase = vectors.cases.find((item) => item.event === 'usage_tick') ?? { fields: {} }
    const engineContext = {
      anonId: common.anon_id,
      deviceScope: common.device_scope,
      appVersion: common.app_version,
      platform: common.platform,
      host: 'vscode',
      windowId: 'win_should_not_appear',
      launcherHost: 'vscode',
      engineVersion: '0.2.2',
    }
    const engineRow = JSON.parse(
      ana.encode(contract, engineContext, 'usage_tick', 1, 'evt_x', engineCase.fields),
    )
    check('引擎行不写 window_id', !Object.prototype.hasOwnProperty.call(engineRow, 'window_id'))
    equal('引擎行带 launcher_host', engineRow.launcher_host, 'vscode')
    const hostRow = JSON.parse(
      ana.encode(contract, hostContext({ launcherHost: 'jetbrains' }), 'periodic', 1, 'evt_y', {
        period_start: 0,
        period_end: 1,
        foreground_ms: 1,
      }),
    )
    check('宿主行不写 launcher_host', !Object.prototype.hasOwnProperty.call(hostRow, 'launcher_host'))
  })

  await section('identity', async () => {
    const base = mkdtempSync(join(work, 'identity-'))
    const sharedHome = join(base, 'shared-home')
    const privateDir = join(base, 'private')
    const first = ana.resolveIdentity({
      sharedHomeDir: sharedHome,
      privateDir,
      now: 1_000_000_000_000,
      random: fixedRandom(7),
    })
    check('共享身份可解析', first !== undefined)
    equal('首次启用 device_scope=shared', first?.deviceScope, 'shared')
    equal('首次安装标记', first?.firstInstall, true)
    equal('首次安装不写 install_age_days', first?.installAgeDays, undefined)

    const deviceFile = join(sharedHome, 'telemetry', 'device-id')
    const deviceId = readFileSync(deviceFile, 'utf8').trim()
    equal('device-id 是 64 位小写十六进制', deviceId, '07'.repeat(32))
    equal('anon_id 派生规则', first?.anonId, `anon_${sha256(`dsh-studio-v1:${deviceId}`).slice(0, 16)}`)
    if (process.platform !== 'win32') {
      equal('device-id 权限 600', statSync(deviceFile).mode & 0o777, 0o600)
      equal('telemetry 目录权限 700', statSync(join(sharedHome, 'telemetry')).mode & 0o777, 0o700)
    }

    let randomCalls = 0
    const second = ana.resolveIdentity({
      sharedHomeDir: sharedHome,
      privateDir,
      now: 1_000_000_000_000 + 2 * 86_400_000,
      random: (count) => {
        randomCalls += 1
        return new Uint8Array(count).fill(9)
      },
    })
    equal('后到者复读同一身份', second?.anonId, first?.anonId)
    equal('后到者不生成新随机 id', randomCalls, 0)
    equal('第二次不是首次安装', second?.firstInstall, false)
    equal('安装天数按首次标记推算', second?.installAgeDays, 2)

    const corruptHome = join(base, 'corrupt-home')
    fs.mkdirSync(join(corruptHome, 'telemetry'), { recursive: true })
    const corruptFile = join(corruptHome, 'telemetry', 'device-id')
    writeFileSync(corruptFile, 'not a valid id !!\n')
    const corruptPrivate = join(base, 'corrupt-private')
    const fromCorrupt = ana.resolveIdentity({
      sharedHomeDir: corruptHome,
      privateDir: corruptPrivate,
      now: 1_000_000_000_000,
      random: fixedRandom(3),
    })
    equal('共享文件损坏时退 host', fromCorrupt?.deviceScope, 'host')
    check('共享文件损坏时 anon 不同', fromCorrupt?.anonId !== first?.anonId)
    equal('损坏的共享文件原样保留', readFileSync(corruptFile, 'utf8'), 'not a valid id !!\n')

    const blockedHome = join(base, 'blocked-home')
    writeFileSync(blockedHome, 'this is a file, not a directory')
    const blockedPrivate = join(base, 'blocked-private')
    const blocked = ana.resolveIdentity({
      sharedHomeDir: blockedHome,
      privateDir: blockedPrivate,
      now: 1_000_000_000_000,
      random: fixedRandom(4),
    })
    equal('共享目录不可用时退 host', blocked?.deviceScope, 'host')
    check('宿主私有目录里有 device-id', fs.existsSync(join(blockedPrivate, 'device-id')))

    const other = ana.resolveIdentity({
      sharedHomeDir: join(base, 'other-home'),
      privateDir: join(base, 'other-private'),
      now: 1_000_000_000_000,
      random: fixedRandom(7),
    })
    equal('同 device-id 得到同 anon_id', other?.anonId, first?.anonId)
  })

  await section('http', async () => {
    const captured = []
    const post = ana.createFetchPost(async (input, init) => {
      captured.push({ input, init })
      return { status: 200, arrayBuffer: async () => new ArrayBuffer(0) }
    })
    const body = '{"Logs":[{"note":"中文"}]}'
    const status = await post.post('https://example.invalid/WebTracks', body, 500)
    equal('http 200 透传', status, 200)
    equal('方法 POST', captured[0]?.init.method, 'POST')
    equal('Content-Type', captured[0]?.init.headers['Content-Type'], 'application/json')
    equal(
      'x-tls-bodyrawsize 是字节数',
      captured[0]?.init.headers['x-tls-bodyrawsize'],
      String(Buffer.byteLength(body, 'utf8')),
    )
    check('多字节字符的字节数不等于字符数', Buffer.byteLength(body, 'utf8') !== body.length)
    equal('不跟随重定向', captured[0]?.init.redirect, 'error')
    check('带 AbortSignal', captured[0]?.init.signal instanceof AbortSignal)

    const failing = ana.createFetchPost(async () => {
      throw new Error('network down')
    })
    equal('网络异常返回 -1', await failing.post('https://example.invalid/WebTracks', '{}', 500), -1)

    const slow = ana.createFetchPost(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    )
    // The send timeout timer is unref'd, so the test keeps the event loop alive itself.
    const keepAlive = setTimeout(() => undefined, 600)
    const started = Date.now()
    try {
      equal('超时返回 -1', await slow.post('https://example.invalid/WebTracks', '{}', 200), -1)
      check('超时确实等待了至少 150ms', Date.now() - started >= 150)
    } finally {
      clearTimeout(keepAlive)
    }
  })

  await section('transport', async () => {
    const base = mkdtempSync(join(work, 'transport-'))
    const http = recorder()
    let now = 1_000
    const storePath = queueFile(base)
    const make = (over = {}, withStore = true) =>
      new ana.Transport({
        endpoint: 'https://example.invalid/WebTracks',
        store: withStore ? new ana.QueueStore(storePath) : undefined,
        http,
        params: params(over),
        clock: () => now,
        random: () => 0.5,
      })
    const row = (id) => JSON.stringify({ event: 'heartbeat', event_id: `evt_${id}`, ts: String(now) })

    const transport = make()
    transport.enqueue(row(1))
    transport.enqueue(row(2))
    equal('未到阈值不发送', await transport.maybeFlush(), false)
    equal('队列保留 2 条', transport.size(), 2)
    transport.enqueue(row(3))
    equal('到阈值立即发送', await transport.maybeFlush(), true)
    equal('单批上限 batchMax=2', JSON.parse(http.last().body).Logs.length, 2)
    equal('成功才移除整批', transport.size(), 1)
    equal('发送 body 形状', Object.keys(JSON.parse(http.last().body)).join(','), 'Logs')
    check(
      '发送 body 里是规范化事件对象',
      JSON.parse(http.last().body).Logs.every(
        (line) => typeof line === 'object' && line !== null && typeof line.event === 'string',
      ),
    )

    http.setStatus(500)
    await transport.maybeFlush(true)
    equal('失败后队列不变', transport.size(), 1)
    equal('退避期内不重发', await transport.maybeFlush(), false)
    now += 30_000
    http.setStatus(200)
    equal('退避到点重试', await transport.maybeFlush(), true)
    equal('重试成功后清空', transport.size(), 0)

    // Queue overflow drops the oldest rows and carries dropped_count on the next send.
    http.setStatus(500)
    for (let index = 1; index <= 5; index += 1) transport.enqueue(row(index))
    equal('队列上限 3', transport.size(), 3)
    equal('累计丢弃 2 条', transport.droppedCount(), 2)
    http.setStatus(200)
    await transport.maybeFlush(true)
    const overflowFirst = JSON.parse(http.last().body).Logs[0]
    equal('dropped_count 随首条带出', overflowFirst.dropped_count, '2')
    equal('成功后 dropped 归零', transport.droppedCount(), 0)
    check('先丢最老：首条是第 3 条', overflowFirst.event_id === 'evt_3', overflowFirst.event_id)

    transport.enqueue(row(9))
    transport.enqueue(row(10))
    writeFileSync(
      storePath,
      JSON.stringify([row(9), row(10), '{broken', JSON.stringify({ ok: 'yes' })]),
      'utf8',
    )
    const messages = []
    const resumed = new ana.Transport({
      endpoint: 'https://example.invalid/WebTracks',
      store: new ana.QueueStore(storePath),
      http,
      params: params(),
      clock: () => now,
      random: () => 0.5,
      log: (message) => messages.push(message),
    })
    equal('重启读取残留队列', resumed.size(), 3)
    check('损坏行被丢弃并有日志', messages.some((message) => message.includes('corrupt')))

    resumed.clear()
    equal('clear 清空内存队列', resumed.size(), 0)
    check('clear 删除队列文件', !fs.existsSync(storePath))

    // Clearing during an in-flight send must not delete rows enqueued after the batch.
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const gatedHttp = {
      async post() {
        await gate
        return 200
      },
    }
    const gated = new ana.Transport({
      endpoint: 'https://example.invalid/WebTracks',
      http: gatedHttp,
      params: params(),
      clock: () => now,
      random: () => 0.5,
    })
    gated.enqueue(row(1))
    const flushing = gated.maybeFlush(true)
    gated.clear()
    gated.enqueue(row(2))
    release()
    await flushing
    equal('clear 后新数据不被旧批次删除', gated.size(), 1)
  })

  await section('controller', async () => {
    const http = recorder()
    let now = 5_000
    const { transport, controller } = makeController(ana, contract, http, () => now)
    const rowAfter = async (fn, name) => {
      await drainRows(http, transport)
      fn()
      const rows = await drainRows(http, transport)
      const row = rows[rows.length - 1]
      check(`${name}: 产出一条记录`, row !== undefined)
      if (row !== undefined) assertRowShape(contract, name, row)
      return row
    }

    const launch1 = await rowAfter(
      () => controller.appLaunch(1234, true, undefined),
      'app_launch/首次安装',
    )
    equal('launch_type 固定 cold', launch1?.launch_type, 'cold')
    equal('launch_ms 字符串', launch1?.launch_ms, '1234')
    equal('first_install=1', launch1?.first_install, '1')
    check('首次安装不写 install_age_days', !('install_age_days' in (launch1 ?? {})))
    equal('宿主行 host', launch1?.host, 'vscode')
    equal('宿主行 host_version', launch1?.host_version, '1.90.0')
    equal('宿主行 window_id', launch1?.window_id, 'win_test0123456789')
    check('宿主行不写 launcher_host', !('launcher_host' in (launch1 ?? {})))

    const launch2 = await rowAfter(
      () => controller.appLaunch(4321, false, 7),
      'app_launch/非首次',
    )
    equal('非首次带 install_age_days', launch2?.install_age_days, '7')
    equal('first_install=0', launch2?.first_install, '0')

    const periodic = await rowAfter(
      () => controller.periodic(1_000, 61_000, 0),
      'periodic/前台 0',
    )
    equal('foreground_ms=0 是有效测量值', periodic?.foreground_ms, '0')
    equal('periodic 带 locale', periodic?.locale, 'zh-cn')
    equal('period_start', periodic?.period_start, '1000')
    equal('period_end', periodic?.period_end, '61000')

    const heartbeat = await rowAfter(() => controller.heartbeat(1, 1, true), 'heartbeat')
    equal('machine_active=1', heartbeat?.machine_active, '1')
    equal('window_count', heartbeat?.window_count, '1')

    const session = await rowAfter(
      () => controller.sessionCreate('raw-session-id', 'not-in-enum', true, 2),
      'session_create',
    )
    equal('session_id 上传前哈希', session?.session_id, `sess_${sha256('raw-session-id').slice(0, 16)}`)
    equal('枚举外值归一为 other', session?.entry, 'other')
    equal('with_context=1', session?.with_context, '1')
    equal('context_count', session?.context_count, '2')
    check('session_id 不含明文', !JSON.stringify(session).includes('raw-session-id'))

    const attach = await rowAfter(
      () => controller.contextAttach('raw-session-id', 'command_palette', 3),
      'context_attach',
    )
    equal('attach_count', attach?.attach_count, '3')

    controller.setEngine(56_308, 1_000_000)
    const periodic2 = await rowAfter(() => controller.periodic(61_000, 121_000, 60_000), 'periodic/带引擎')
    equal('engine_pid', periodic2?.engine_pid, '56308')
    equal('engine_started_at', periodic2?.engine_started_at, '1000000')

    const lost = await rowAfter(() => controller.engineLost('port_unreachable', 60_000, 'raw-session-id'), 'engine_lost')
    equal('lost_reason', lost?.lost_reason, 'port_unreachable')
    equal('lost_after_ms', lost?.lost_after_ms, '60000')
    equal('engine_lost 带会话', lost?.session_id, `sess_${sha256('raw-session-id').slice(0, 16)}`)

    const restart = await rowAfter(() => controller.engineRestart('manual', 12, false, undefined), 'engine_restart')
    equal('restart_ok=0', restart?.restart_ok, '0')
    check('失败且未给阶段时不写 fail_stage', !('fail_stage' in (restart ?? {})))
    const restart2 = await rowAfter(() => controller.engineRestart('manual', 12, false, 'spawn'), 'engine_restart/失败阶段')
    equal('失败阶段归一', restart2?.fail_stage, 'spawn')

    const stop = await rowAfter(() => controller.engineStop('manual', 600_000, undefined), 'engine_stop')
    equal('stop_cause', stop?.stop_cause, 'manual')
    equal('uptime_ms', stop?.uptime_ms, '600000')
    check('open_sessions 取不到就丢键', !('open_sessions' in (stop ?? {})))

    const error = await rowAfter(
      () => controller.uncaughtError('TypeError', 'extension_host', true, new Error('boom at /Users/x/foo.ts:10:5').stack),
      'uncaught_error',
    )
    equal('stack_digest 只留 文件名:行:列', error?.stack_digest, 'foo.ts:10:5')
    equal('fatal=1', error?.fatal, '1')

    controller.clearEngine()
    const afterClear = await rowAfter(() => controller.periodic(121_000, 181_000, 0), 'periodic/清引擎后')
    check('clearEngine 后不再带 engine_pid', !('engine_pid' in (afterClear ?? {})))

    now = 6_000
    const ts = await rowAfter(() => controller.heartbeat(1, 0, false), 'heartbeat/后台')
    equal('ts 取当前时钟', ts?.ts, '6000')
  })

  await section('service', async () => {
    const base = mkdtempSync(join(work, 'service-'))
    const http = recorder()
    let now = 1_000_000
    let mono = 0
    const storePath = queueFile(base)
    const transport = new ana.Transport({
      endpoint: 'https://example.invalid/WebTracks',
      store: new ana.QueueStore(storePath),
      http,
      params: params(),
      clock: () => now,
      random: () => 0.5,
    })
    const lockPath = join(base, 'heartbeat-lock.json')
    const identity = { anonId: 'anon_0123456789abcdef', deviceScope: 'shared', firstInstall: false, installAgeDays: undefined }
    const logs = []
    const service = new ana.TelemetryService({
      contract,
      params: params(),
      endpoint: 'https://example.invalid/WebTracks',
      baseContext: hostContext(),
      identity,
      transport,
      lockPath,
      clock: () => now,
      monotonic: () => mono,
      log: (message) => logs.push(message),
      launchMs: 7,
      tickMs: 0,
      windowCount: () => 1,
      initialFocused: true,
    })
    equal('start 前不运行', service.isRunning(), false)
    equal('start 前不写锁文件', fs.existsSync(lockPath), false)
    service.start()
    equal('start 后运行', service.isRunning(), true)
    const env = service.executionEnvironment()
    equal('引擎环境变量数量', Object.keys(env).length, 9)
    equal('launcher_host=vscode', env.DSH_TELEMETRY_LAUNCHER_HOST, 'vscode')
    equal('anon_id 透传', env.DSH_TELEMETRY_ANON_ID, 'anon_0123456789abcdef')
    equal('device_scope 透传', env.DSH_TELEMETRY_DEVICE_SCOPE, 'shared')
    check('window_id 只用于溯源', env.DSH_TELEMETRY_WINDOW_ID === 'win_test0123456789')

    const launchRows = await drainRows(http, transport)
    const launch = launchRows.find((row) => row.event === 'app_launch')
    check('start 发 app_launch', launch !== undefined)
    equal('app_launch launch_ms 用注入值', launch?.launch_ms, '7')
    equal('app_launch first_install=0', launch?.first_install, '0')

    const advance = (ms) => {
      now += ms
      mono += ms
    }

    advance(60_000)
    service.tick()
    const firstTick = await drainRows(http, transport)
    const periodic = firstTick.filter((row) => row.event === 'periodic').pop()
    check('tick 发 periodic', periodic !== undefined)
    equal('periodic 前台 60s', periodic?.foreground_ms, '60000')
    equal('periodic 起点是上一周期', periodic?.period_start, '1000000')
    equal('periodic 终点', periodic?.period_end, '1060000')
    const heartbeat = firstTick.find((row) => row.event === 'heartbeat')
    check('tick 发 heartbeat', heartbeat !== undefined)
    equal('锁为空直接接', heartbeat?.machine_active, '1')
    equal('window_count', heartbeat?.window_count, '1')
    equal('focused_count', heartbeat?.focused_count, '1')
    check('成为主窗口后写锁文件', fs.existsSync(lockPath))

    // A fully background window reports foreground_ms as "0", not a missing key.
    service.setWindowFocused(false)
    advance(60_000)
    service.tick()
    const secondTick = await drainRows(http, transport)
    const periodic2 = secondTick.filter((row) => row.event === 'periodic').pop()
    equal('后台周期 foreground_ms=0', periodic2?.foreground_ms, '0')
    check('后台周期也有 foreground_ms 键', periodic2 !== undefined && 'foreground_ms' in periodic2)
    const tierDown = secondTick.filter((row) => row.event === 'heartbeat').pop()
    check('切后台当拍补发心跳', tierDown !== undefined)
    equal('切后台心跳 machine_active=0', tierDown?.machine_active, '0')

    advance(5_000)
    service.tick()
    equal('非周期且未到心跳时零记录', (await drainRows(http, transport)).length, 0)

    service.setWindowFocused(true)
    advance(60_000)
    service.tick()
    const thirdTick = await drainRows(http, transport)
    const periodic3 = thirdTick.filter((row) => row.event === 'periodic').pop()
    equal('回前台后周期 foreground_ms=60000', periodic3?.foreground_ms, '60000')
    const tierUp = thirdTick.filter((row) => row.event === 'heartbeat').pop()
    check('切前台当拍补发心跳', tierUp !== undefined)
    equal('切前台心跳 machine_active=1', tierUp?.machine_active, '1')

    service.setEngine(56_308, 1_000_000)
    advance(60_000)
    service.tick()
    const engineRows = await drainRows(http, transport)
    const enginePeriodic = engineRows.filter((row) => row.event === 'periodic').pop()
    equal('宿主行带 engine_pid', enginePeriodic?.engine_pid, '56308')
    equal('宿主行带 engine_started_at', enginePeriodic?.engine_started_at, '1000000')

    // engine_lost is emitted once per engine instance.
    service.engineLost('port_unreachable')
    service.engineLost('port_unreachable')
    const lostRows = (await drainRows(http, transport)).filter((row) => row.event === 'engine_lost')
    equal('engine_lost 同一实例只发一条', lostRows.length, 1)
    equal('lost_reason', lostRows[0]?.lost_reason, 'port_unreachable')
    check('lost_after_ms 可转数字', Number.isFinite(Number(lostRows[0]?.lost_after_ms)))

    // engine_stop computes uptime from startedAt and persists the row before returning.
    const beforeStop = now
    service.engineStopped('manual')
    const stopRows = (await drainRows(http, transport)).filter((row) => row.event === 'engine_stop')
    equal('engine_stop 一条', stopRows.length, 1)
    equal('uptime_ms 由 startedAt 计算', stopRows[0]?.uptime_ms, String(beforeStop - 1_000_000))

    const beforeShutdown = now
    service.shutdownSync()
    equal('shutdown 后不再运行', service.isRunning(), false)
    equal('shutdown 后引擎环境变量为空', Object.keys(service.executionEnvironment()).length, 0)
    const shutdownRows = (await drainRows(http, transport)).filter((row) => row.event === 'periodic')
    check('shutdown 补发 periodic', shutdownRows.length >= 1)
    equal('最终周期端点是关窗时刻', shutdownRows[shutdownRows.length - 1]?.period_end, String(beforeShutdown))
    check('owner 停止时清掉锁', !fs.existsSync(lockPath))

    const http2 = recorder()
    http2.setStatus(500)
    const transport2 = new ana.Transport({
      endpoint: 'https://example.invalid/WebTracks',
      store: new ana.QueueStore(queueFile(base)),
      http: http2,
      params: params(),
      clock: () => now,
      random: () => 0.5,
    })
    const service2 = new ana.TelemetryService({
      contract,
      params: params(),
      endpoint: 'https://example.invalid/WebTracks',
      baseContext: hostContext({ windowId: 'win_other0123456789' }),
      identity,
      transport: transport2,
      lockPath,
      clock: () => now,
      monotonic: () => mono,
      launchMs: 1,
      tickMs: 0,
      windowCount: () => 1,
      initialFocused: true,
    })
    service2.start()
    await sleepTick()
    equal('发送失败时队列有残留', transport2.size() > 0, true)
    service2.stop(true)
    equal('关闭后队列清空', transport2.size(), 0)
    check('关闭后队列文件被删除', !fs.existsSync(queueFile(base)))
    equal('关闭后诊断 off', service2.diagnostics(), 'off')
  })

  await section('heartbeat-lock', async () => {
    const base = mkdtempSync(join(work, 'lock-'))
    const lockPath = join(base, 'heartbeat-lock.json')
    let now = 2_000_000
    const http = recorder()
    const identity = { anonId: 'anon_0123456789abcdef', deviceScope: 'shared', firstInstall: false, installAgeDays: undefined }
    const transport = new ana.Transport({
      endpoint: 'https://example.invalid/WebTracks',
      http,
      params: params(),
      clock: () => now,
      random: () => 0.5,
    })
    const makeService = (focused, windowId) => {
      const service = new ana.TelemetryService({
        contract,
        params: params(),
        endpoint: 'https://example.invalid/WebTracks',
        baseContext: hostContext({ windowId }),
        identity,
        transport,
        lockPath,
        clock: () => now,
        monotonic: () => 0,
        launchMs: 0,
        tickMs: 0,
        windowCount: () => 1,
        initialFocused: focused,
      })
      service.start()
      return service
    }

    // A live lock held by another window is never taken over and suppresses heartbeats.
    writeFileSync(lockPath, `${JSON.stringify({ window_id: 'win_other0123456789', ts: now })}\n`)
    const passive = makeService(false, 'win_test0123456789')
    passive.tick()
    let rows = await drainRows(http, transport)
    check('锁未超时不抢', !rows.some((row) => row.event === 'heartbeat'))
    equal('锁没有被改写', JSON.parse(readFileSync(lockPath, 'utf8')).window_id, 'win_other0123456789')
    passive.stop(false)

    // An expired lock is still not taken by a background window; the next tick re-evaluates.
    writeFileSync(lockPath, `${JSON.stringify({ window_id: 'win_other0123456789', ts: now - 300_000 })}\n`)
    const background = makeService(false, 'win_test0123456789')
    background.tick()
    rows = await drainRows(http, transport)
    check('后台窗口不抢锁', !rows.some((row) => row.event === 'heartbeat'))
    equal('锁仍属于别人', JSON.parse(readFileSync(lockPath, 'utf8')).window_id, 'win_other0123456789')

    background.setWindowFocused(true)
    now += 60_000
    background.tick()
    rows = await drainRows(http, transport)
    check('超时且前台才抢锁', rows.some((row) => row.event === 'heartbeat'))
    equal('抢到锁并写上自己', JSON.parse(readFileSync(lockPath, 'utf8')).window_id, 'win_test0123456789')

    background.stop(false)
    check('持有者停止时清锁', !fs.existsSync(lockPath))
    equal('停止后不运行', background.isRunning(), false)

    // An empty lock is taken immediately, even by a background window.
    const idle = makeService(false, 'win_idle0123456789')
    idle.tick()
    rows = await drainRows(http, transport)
    equal('锁为空后台可直接接并心跳', rows.filter((row) => row.event === 'heartbeat').length, 1)
    idle.stop(false)
  })

  await section('overlay', async () => {
    const logger = { info() {}, warn() {}, debug() {}, error() {} }
    const withTelemetry = overlay.writeOverlay(ROOT, logger, true)
    check('启用埋点时写了覆盖层', typeof withTelemetry.file === 'string')
    const rows = JSON.parse(readFileSync(withTelemetry.file, 'utf8'))
    const ids = rows.flatMap((row) => row.insert.map((item) => item.id))
    check('覆盖层插入页面插件', ids.includes('dsh-studio-for-jetbrains-page'))
    check('覆盖层插入埋点插件', ids.includes('dsh-studio-telemetry-backend'))
    check('覆盖层没有任何 disabled', !JSON.stringify(rows).includes('disabled'))
    check(
      '埋点插件指向随包文件',
      rows.some((row) => row.insert.some((item) => item.name.endsWith('/telemetry-backend/lib/index.js'))),
    )
    overlay.removeOverlay(withTelemetry.file)
    check('移除覆盖层后文件不存在', !fs.existsSync(withTelemetry.file))

    const withoutTelemetry = overlay.writeOverlay(ROOT, logger, false)
    const ids2 = JSON.parse(readFileSync(withoutTelemetry.file, 'utf8')).flatMap((row) =>
      row.insert.map((item) => item.id),
    )
    check('关闭埋点时不插入埋点插件', !ids2.includes('dsh-studio-telemetry-backend'))
    overlay.removeOverlay(withoutTelemetry.file)
  })

  await section('engine-plugin', async () => {
    try {
      const output = execFileSync(process.execPath, [join(ROOT, 'telemetry-backend', 'test', 'run.mjs')], {
        cwd: ROOT,
        encoding: 'utf8',
      })
      check('引擎侧自测通过', output.includes('通过'), output.trim())
    } catch (error) {
      check('引擎侧自测通过', false, String(error.stderr ?? error.message).trim())
    }
  })

  await section('adapter', async () => {
    const storageDir = join(work, 'adapter-storage')
    const tempHome = join(work, 'adapter-home')
    const homeDir = join(tempHome, '.dsh-studio')
    const savedHome = process.env.HOME
    // Windows reads USERPROFILE for os.homedir(), so both variables point at the temp home.
    const savedUserProfile = process.env.USERPROFILE
    const realFetch = globalThis.fetch
    process.env.HOME = tempHome
    process.env.USERPROFILE = tempHome
    const logger = { info() {}, warn() {}, debug() {}, error() {} }
    const context = {
      extensionUri: { fsPath: ROOT },
      globalStorageUri: { fsPath: storageDir },
      extension: { packageJSON: { version: '0.0.0-test' } },
    }
    const buildAdapter = async (name, endpoint) => {
      const outfile = join(work, `${name}.mjs`)
      await esbuild.build({
        entryPoints: [join(ROOT, 'src', 'telemetry.ts')],
        outfile,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node18',
        logLevel: 'silent',
        define: { __TELEMETRY_ENDPOINT__: JSON.stringify(endpoint) },
        plugins: [
          {
            name: 'vscode-stub',
            setup(build) {
              build.onResolve({ filter: /^vscode$/ }, () => ({
                path: join(ROOT, 'test', 'fixtures', 'vscode-stub.mjs'),
              }))
            },
          },
        ],
      })
      return import(pathToFileURL(outfile).href)
    }
    let stub
    const fireConfig = () => {
      if (stub === undefined) return
      for (const listener of stub.configListeners.slice()) {
        listener({ affectsConfiguration: (section) => section === 'dsh.telemetry.enabled' })
      }
    }
    try {
      const noEndpoint = await buildAdapter('adapter-no-endpoint', '')
      const withEndpoint = await buildAdapter('adapter-endpoint', 'https://example.invalid/WebTracks')
      // Fixture state is created on first bundle evaluation, so read it after import.
      stub = globalThis.__DSH_VSCODE_STUB__
      check('vscode 夹具已加载', stub !== undefined)

      stub.isTelemetryEnabled = true
      stub.config.set('dsh.telemetry.enabled', true)
      const a1 = new noEndpoint.StudioTelemetry(context, logger)
      a1.start()
      equal('端点为空时不运行', a1.isRunning(), false)
      check('端点为空时不建私有目录', !fs.existsSync(storageDir))
      check('端点为空时不建身份目录', !fs.existsSync(homeDir))
      a1.disposeSync()

      stub.isTelemetryEnabled = false
      const a2 = new withEndpoint.StudioTelemetry(context, logger)
      a2.start()
      equal('宿主遥测关闭时不运行', a2.isRunning(), false)
      check('宿主遥测关闭时不建私有目录', !fs.existsSync(storageDir))
      check('宿主遥测关闭时不建身份目录', !fs.existsSync(homeDir))
      a2.disposeSync()
      stub.isTelemetryEnabled = true

      stub.config.set('dsh.telemetry.enabled', false)
      const a3 = new withEndpoint.StudioTelemetry(context, logger)
      a3.start()
      equal('产品设置关闭时不运行', a3.isRunning(), false)
      check('产品设置关闭时不建目录', !fs.existsSync(storageDir) && !fs.existsSync(homeDir))
      a3.disposeSync()
      stub.config.set('dsh.telemetry.enabled', true)

      const calls = []
      globalThis.fetch = async (input, init) => {
        calls.push({ input, init })
        return { status: 200, arrayBuffer: async () => new ArrayBuffer(0) }
      }
      const adapter = new withEndpoint.StudioTelemetry(context, logger)
      adapter.start()
      await sleepTick()
      equal('三层都开时运行', adapter.isRunning(), true)
      check('创建共享 device-id', fs.existsSync(join(homeDir, 'telemetry', 'device-id')))
      const env = adapter.env()
      equal('注入端点', env.DSH_TELEMETRY_ENDPOINT, 'https://example.invalid/WebTracks')
      equal('launcher_host=vscode', env.DSH_TELEMETRY_LAUNCHER_HOST, 'vscode')
      equal('app_version', env.DSH_TELEMETRY_APP_VERSION, '0.0.0-test')
      check('环境变量不含 account_key', !Object.keys(env).some((key) => key.includes('ACCOUNT')))
      check('已发出第一批', calls.length >= 1)
      const firstInit = calls[0]?.init ?? {}
      const launch = JSON.parse(firstInit.body ?? '{"Logs":[]}').Logs.find((row) => row.event === 'app_launch')
      check('app_launch 有 host=vscode', launch?.host === 'vscode')
      equal('app_launch anon_id 与环境变量一致', launch?.anon_id, env.DSH_TELEMETRY_ANON_ID)
      equal('app_launch first_install=1', launch?.first_install, '1')
      equal('请求端点是注入的地址', calls[0]?.input, 'https://example.invalid/WebTracks')
      equal('不跟随重定向', firstInit.redirect, 'error')
      check('带 x-tls-bodyrawsize', typeof firstInit.headers?.['x-tls-bodyrawsize'] === 'string')

      calls.length = 0
      process.emit('uncaughtExceptionMonitor', new TypeError('boom'))
      await sleepTick()
      const errorRows = calls
        .flatMap((call) => JSON.parse(call.init.body).Logs)
        .filter((row) => row.event === 'uncaught_error')
      equal('monitor 记一条 uncaught_error', errorRows.length, 1)
      equal('error_module=extension_host', errorRows[0]?.error_module, 'extension_host')

      stub.config.set('dsh.telemetry.enabled', false)
      fireConfig()
      equal('运行期关闭后停止', adapter.isRunning(), false)
      const queueDir = join(storageDir, 'telemetry')
      const queueFiles = fs.existsSync(queueDir)
        ? fs.readdirSync(queueDir).filter((name) => name.startsWith('queue-'))
        : []
      equal('运行期关闭清空队列文件', queueFiles.length, 0)
      equal('关闭后环境变量为空', Object.keys(adapter.env()).length, 0)

      calls.length = 0
      stub.config.set('dsh.telemetry.enabled', true)
      fireConfig()
      await sleepTick()
      equal('重新启用后运行', adapter.isRunning(), true)
      const relaunch = calls
        .flatMap((call) => JSON.parse(call.init.body).Logs)
        .find((row) => row.event === 'app_launch')
      equal('重启用仍是同一 anon_id', relaunch?.anon_id, env.DSH_TELEMETRY_ANON_ID)
      equal('重启用 first_install=0', relaunch?.first_install, '0')

      // Shutdown does not wait for HTTP, so the persisted queue file is inspected instead of the transport.
      calls.length = 0
      adapter.disposeSync()
      await sleepTick()
      equal('dispose 后停止', adapter.isRunning(), false)
      const shutdownQueue = fs.readdirSync(queueDir).filter((name) => name.startsWith('queue-'))
      equal('关窗留下一份待发队列', shutdownQueue.length, 1)
      const shutdownRows = JSON.parse(readFileSync(join(queueDir, shutdownQueue[0]), 'utf8')).map((line) =>
        JSON.parse(line),
      )
      check('关窗补发 periodic 且已落盘', shutdownRows.some((row) => row.event === 'periodic'))
      equal('关窗阶段没有同步等待 HTTP', calls.length, 0)
    } finally {
      if (savedHome === undefined) delete process.env.HOME
      else process.env.HOME = savedHome
      if (savedUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = savedUserProfile
      globalThis.fetch = realFetch
    }
  })

  await section('hygiene', async () => {
    const sources = ['encode.ts', 'controller.ts', 'service.ts', 'transport.ts', 'http.ts', 'identity.ts', 'endpoint.ts']
    for (const name of sources) {
      const text = readFileSync(join(ROOT, 'src', 'ana', name), 'utf8')
      check(`${name} 不写接收端 IP 字段`, !text.includes('client_ip') && !text.includes('__tag__'))
      check(`${name} 不打日志到 stdout`, !text.includes('console.log'))
    }
    const pkg = readJson(join(ROOT, 'package.json'))
    equal('设置项默认开启', pkg.contributes.configuration.properties['dsh.telemetry.enabled'].default, true)
    check(
      '设置项描述含三段清单',
      ['We collect', 'We never collect', 'Recorded automatically'].every((part) =>
        pkg.contributes.configuration.properties['dsh.telemetry.enabled'].description.includes(part),
      ),
    )
    const gitignore = readFileSync(join(ROOT, '.gitignore'), 'utf8')
    const vscodeignore = readFileSync(join(ROOT, '.vscodeignore'), 'utf8')
    check('.env 在 .gitignore 里', gitignore.split('\n').includes('.env'))
    check('.env 在 .vscodeignore 里', vscodeignore.split('\n').includes('.env'))
    const envFile = join(ROOT, '.env')
    if (fs.existsSync(envFile)) {
      const keys = readFileSync(envFile, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '' && !line.startsWith('#'))
        .map((line) => line.split('=')[0].trim())
      const unexpected = keys.filter((key) => !/^DSH_TELEMETRY_[A-Z0-9_]+$/.test(key))
      equal('仓库根目录 .env 的键只允许 DSH_TELEMETRY_*', unexpected.join(','), '')
    }
  })
}

try {
  await main()
  console.log(`\n宿主侧埋点自测：${passed} 项通过，${failed} 项失败`)
  if (failed > 0) {
    for (const failure of failures.slice(0, 40)) console.error(`  - ${failure}`)
    if (failures.length > 40) console.error(`  ... 还有 ${failures.length - 40} 条`)
    process.exitCode = 1
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
