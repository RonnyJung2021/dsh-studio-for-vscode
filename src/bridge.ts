import type { Logger } from './log'

export const PROTOCOL_VERSION = 1
export const HOST_CAPABILITIES = ['editor.openFile', 'editor.openUrl', 'clipboard.read', 'clipboard.write'] as const

export type BridgeState = 'idle' | 'waiting' | 'open' | 'unavailable' | 'closed'

export class BridgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'BridgeError'
  }
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface Waiter {
  resolve: (state: 'open' | 'unavailable') => void
  timer: ReturnType<typeof setTimeout>
}

/** Host-side bridge: the protocol table is the only contract and no DSH service is assumed. */
export class HostBridge {
  private currentState: BridgeState = 'idle'
  private readonly pending = new Map<number, Pending>()
  private readonly handlers = new Map<string, (params: unknown) => unknown | Promise<unknown>>()
  private readonly eventHandlers = new Map<string, Set<(payload: unknown) => void>>()
  private readonly waiters: Waiter[] = []
  private nextId = 1
  private helloSeen = false
  private helloResult: unknown
  private pageCapabilities: string[] = []
  /** Extra capability markers added per platform and tool availability; no new method names. */
  private readonly extraCapabilities: string[] = []

  constructor(
    private readonly send: (message: unknown) => void,
    private readonly nonce: string,
    private readonly logger: Logger,
    private readonly engineInfo?: () => { name: string; version: string },
    private readonly projectPath?: string,
    private readonly protocol: number = PROTOCOL_VERSION,
  ) {
    this.handlers.set('system.hello', (params) => this.onHello(params))
  }

  state(): BridgeState {
    return this.currentState
  }

  pageSupports(method: string): boolean {
    return this.pageCapabilities.includes(method)
  }

  addCapability(name: string): void {
    if (!this.extraCapabilities.includes(name)) this.extraCapabilities.push(name)
  }

  request<T>(method: string, params?: unknown, timeoutMs = 10_000): Promise<T> {
    if (this.currentState === 'closed') {
      return Promise.reject(new BridgeError('E_BRIDGE_CLOSED', '桥已关闭'))
    }
    if (this.currentState !== 'open') {
      return Promise.reject(new BridgeError('E_NOT_READY', '页面尚未握手'))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new BridgeError('E_TIMEOUT', `请求 ${method} 超时`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      })
      this.send({ k: 'req', id, method, params })
    })
  }

  notify(topic: string, payload?: unknown): void {
    if (this.currentState !== 'open') return
    this.send({ k: 'evt', topic, payload })
  }

  handle(method: string, fn: (params: unknown) => unknown | Promise<unknown>): void {
    this.handlers.set(method, fn)
  }

  onEvent(topic: string, fn: (payload: unknown) => void): void {
    const set = this.eventHandlers.get(topic) ?? new Set<(payload: unknown) => void>()
    set.add(fn)
    this.eventHandlers.set(topic, set)
  }

  /** A hello timeout only yields unavailable; a late hello still moves the state back to open. */
  waitForHello(timeoutMs: number): Promise<'open' | 'unavailable'> {
    if (this.currentState === 'open') return Promise.resolve('open')
    if (this.currentState === 'closed') return Promise.resolve('unavailable')
    this.currentState = 'waiting'
    return new Promise<'open' | 'unavailable'>((resolve) => {
      const waiter = {} as Waiter
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        if (this.currentState === 'waiting') {
          this.currentState = 'unavailable'
          this.logger.warn('page', `hello 在 ${timeoutMs}ms 内没有到达，交互命令隐藏，只保留嵌入`)
        }
        resolve('unavailable')
      }, timeoutMs)
      waiter.resolve = resolve
      waiter.timer = timer
      this.waiters.push(waiter)
    })
  }

  handlePageMessage(message: unknown): void {
    if (this.currentState === 'closed') return
    if (typeof message !== 'object' || message === null) return
    const value = message as Record<string, unknown>
    switch (value.k) {
      case 'res':
        this.handleResponse(value)
        break
      case 'evt':
        this.handleEvent(value)
        break
      case 'req':
        void this.handleRequest(value)
        break
      default:
        break
    }
  }

  close(): void {
    if (this.currentState === 'closed') return
    this.currentState = 'closed'
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new BridgeError('E_BRIDGE_CLOSED', '桥已关闭'))
    }
    this.pending.clear()
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve('unavailable')
    }
  }

  private onHello(params: unknown): unknown {
    if (typeof params !== 'object' || params === null) {
      throw new BridgeError('E_INVALID_PARAMS', 'hello 参数无效')
    }
    const value = params as Record<string, unknown>
    if (value.nonce !== this.nonce) {
      throw new BridgeError('E_HANDSHAKE', 'hello nonce 不匹配')
    }
    if (value.protocol !== this.protocol) {
      throw new BridgeError('E_PROTOCOL_VERSION', `协议版本不匹配：页面 ${String(value.protocol)}，宿主 ${this.protocol}`)
    }
    if (this.helloSeen) return this.helloResult
    this.helloSeen = true
    this.pageCapabilities = Array.isArray(value.capabilities)
      ? value.capabilities.filter((item): item is string => typeof item === 'string')
      : []
    this.helloResult = {
      capabilities: [...HOST_CAPABILITIES, ...this.extraCapabilities],
      engine: this.engineInfo?.() ?? { name: 'DSH', version: 'unknown' },
      ...(this.projectPath === undefined ? {} : { projectPath: this.projectPath }),
    }
    this.currentState = 'open'
    this.logger.info(
      'page',
      `[page] hello nonce=ok protocol=${this.protocol} capabilities=${this.pageCapabilities.length}`,
    )
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve('open')
    }
    return this.helloResult
  }

  private handleResponse(value: Record<string, unknown>): void {
    const id = typeof value.id === 'number' ? value.id : -1
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if (typeof value.error === 'object' && value.error !== null) {
      const error = value.error as Record<string, unknown>
      pending.reject(
        new BridgeError(
          typeof error.code === 'string' ? error.code : 'E_INTERNAL',
          typeof error.message === 'string' ? error.message : '页面请求失败',
        ),
      )
      return
    }
    pending.resolve(value.result)
  }

  private handleEvent(value: Record<string, unknown>): void {
    if (typeof value.topic !== 'string') return
    const handlers = this.eventHandlers.get(value.topic)
    if (handlers === undefined) return
    for (const handler of handlers) {
      try {
        handler(value.payload)
      } catch (error) {
        this.logger.warn('page', `事件 ${value.topic} 处理失败：${String(error)}`)
      }
    }
  }

  private async handleRequest(value: Record<string, unknown>): Promise<void> {
    const id = typeof value.id === 'number' ? value.id : -1
    const method = typeof value.method === 'string' ? value.method : ''
    const handler = this.handlers.get(method)
    if (handler === undefined) {
      this.send({ k: 'res', id, error: { code: 'E_NOT_SUPPORTED', message: `不支持的方法：${method}` } })
      return
    }
    try {
      const result = await handler(value.params)
      this.send({ k: 'res', id, result })
    } catch (error) {
      const code = error instanceof BridgeError ? error.code : 'E_INTERNAL'
      this.send({ k: 'res', id, error: { code, message: error instanceof Error ? error.message : '处理失败' } })
    }
  }
}
