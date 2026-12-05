export const PROTOCOL_VERSION = 1

const HELLO_RETRY_MS = 500
const HELLO_TIMEOUT_MS = 10_000
const DEFAULT_TIMEOUT_MS = 10_000

export type PageBridgeState = 'idle' | 'open' | 'closed'

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: number
}

/** Page-side bridge: the only place that touches postMessage; it depends on no DSH service. */
export class PageBridge {
  private currentState: PageBridgeState = 'idle'
  private nextId = 1
  private helloId = 0
  private helloTimer: number | undefined
  private capabilities: string[] = []
  private readonly pending = new Map<number, Pending>()
  private readonly handlers = new Map<string, (params: unknown) => unknown | Promise<unknown>>()
  private readonly eventHandlers = new Map<string, Set<(payload: unknown) => void>>()
  private readonly openListeners: Array<() => void> = []
  private hostCapabilities: string[] = []
  private projectPathValue: string | undefined
  private readonly openPromise: Promise<void>
  private resolveOpen!: () => void

  constructor(
    private readonly nonce: string,
    private readonly protocol: number = PROTOCOL_VERSION,
  ) {
    this.openPromise = new Promise<void>((resolve) => {
      this.resolveOpen = resolve
    })
    window.addEventListener('message', (event) => this.onMessage(event))
  }

  state(): PageBridgeState {
    return this.currentState
  }

  supports(method: string): boolean {
    return this.hostCapabilities.includes(method)
  }

  projectPath(): string | undefined {
    return this.projectPathValue
  }

  onOpen(listener: () => void): void {
    if (this.currentState === 'open') {
      listener()
      return
    }
    this.openListeners.push(listener)
  }

  /** Resend hello every 500ms and stop on reply; give up after 10s. */
  start(capabilities: string[]): void {
    this.capabilities = capabilities
    const startedAt = Date.now()
    this.sendHello()
    this.helloTimer = window.setInterval(() => {
      if (this.currentState === 'open') {
        this.stopHello()
        return
      }
      if (Date.now() - startedAt > HELLO_TIMEOUT_MS) {
        this.stopHello()
        console.warn('[dsh-studio-for-vscode] hello 超时：桥保持关闭')
        return
      }
      this.sendHello()
    }, HELLO_RETRY_MS)
  }

  request<T>(method: string, params?: unknown, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
    if (this.currentState === 'closed') {
      return Promise.reject(new Error('E_BRIDGE_CLOSED'))
    }
    const send = (): Promise<T> => this.sendRequest<T>(method, params, timeoutMs)
    if (this.currentState === 'open') return send()
    return this.openPromise.then(send)
  }

  notify(topic: string, payload?: unknown): void {
    if (this.currentState !== 'open') return
    this.post({ k: 'evt', topic, payload })
  }

  handle(method: string, fn: (params: unknown) => unknown | Promise<unknown>): void {
    this.handlers.set(method, fn)
  }

  onEvent(topic: string, fn: (payload: unknown) => void): void {
    const set = this.eventHandlers.get(topic) ?? new Set<(payload: unknown) => void>()
    set.add(fn)
    this.eventHandlers.set(topic, set)
  }

  close(): void {
    if (this.currentState === 'closed') return
    this.currentState = 'closed'
    this.stopHello()
    for (const pending of this.pending.values()) {
      window.clearTimeout(pending.timer)
      pending.reject(new Error('E_BRIDGE_CLOSED'))
    }
    this.pending.clear()
  }

  private sendHello(): void {
    this.helloId = this.nextId++
    this.post({
      k: 'req',
      id: this.helloId,
      method: 'system.hello',
      params: { nonce: this.nonce, protocol: this.protocol, capabilities: this.capabilities },
    })
  }

  private stopHello(): void {
    if (this.helloTimer !== undefined) {
      window.clearInterval(this.helloTimer)
      this.helloTimer = undefined
    }
  }

  private sendRequest<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`E_TIMEOUT: ${method}`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      })
      this.post({ k: 'req', id, method, params })
    })
  }

  private post(message: unknown): void {
    if (!window.parent) return
    window.parent.postMessage({ __dshStudioForVSCode: 1, dir: 'to-host', m: message }, '*')
  }

  private onMessage(event: MessageEvent): void {
    if (event.source !== window.parent) return
    const data = event.data as Record<string, unknown> | null
    if (data === null || typeof data !== 'object') return
    if (data.__dshStudioForVSCode !== 1 || data.dir !== 'to-guest') return
    const message = data.m
    if (typeof message !== 'object' || message === null) return
    const value = message as Record<string, unknown>
    if (value.k === 'res') this.handleResponse(value)
    else if (value.k === 'req') void this.handleRequest(value)
    else if (value.k === 'evt') this.handleEvent(value)
  }

  private handleResponse(value: Record<string, unknown>): void {
    const id = typeof value.id === 'number' ? value.id : -1
    if (id === this.helloId) {
      if (typeof value.error === 'object' && value.error !== null) {
        const error = value.error as Record<string, unknown>
        console.warn('[dsh-studio-for-vscode] hello 被拒绝：', error.code, error.message)
        this.stopHello()
        return
      }
      if (typeof value.result !== 'object' || value.result === null) return
      const result = value.result as Record<string, unknown>
      this.hostCapabilities = Array.isArray(result.capabilities)
        ? result.capabilities.filter((item): item is string => typeof item === 'string')
        : []
      this.projectPathValue = typeof result.projectPath === 'string' ? result.projectPath : undefined
      this.open()
      return
    }
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    window.clearTimeout(pending.timer)
    if (typeof value.error === 'object' && value.error !== null) {
      const error = value.error as Record<string, unknown>
      pending.reject(new Error(`${String(error.code ?? 'E_INTERNAL')}: ${String(error.message ?? '')}`))
      return
    }
    pending.resolve(value.result)
  }

  private open(): void {
    if (this.currentState === 'open') return
    this.currentState = 'open'
    this.stopHello()
    this.resolveOpen()
    for (const listener of this.openListeners.splice(0)) {
      try {
        listener()
      } catch (error) {
        console.warn('[dsh-studio-for-vscode] open 回调失败：', error)
      }
    }
  }

  private async handleRequest(value: Record<string, unknown>): Promise<void> {
    const id = typeof value.id === 'number' ? value.id : -1
    const method = typeof value.method === 'string' ? value.method : ''
    const handler = this.handlers.get(method)
    if (handler === undefined) {
      this.post({ k: 'res', id, error: { code: 'E_NOT_SUPPORTED', message: `不支持的方法：${method}` } })
      return
    }
    try {
      const result = await handler(value.params)
      this.post({ k: 'res', id, result })
    } catch (error) {
      this.post({
        k: 'res',
        id,
        error: { code: 'E_INTERNAL', message: error instanceof Error ? error.message : String(error) },
      })
    }
  }

  private handleEvent(value: Record<string, unknown>): void {
    if (typeof value.topic !== 'string') return
    const handlers = this.eventHandlers.get(value.topic)
    if (handlers === undefined) return
    for (const handler of handlers) {
      try {
        handler(value.payload)
      } catch (error) {
        console.warn('[dsh-studio-for-vscode] 事件处理失败：', error)
      }
    }
  }
}
