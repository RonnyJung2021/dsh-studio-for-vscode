import type { PageBridge } from './bridge'

/**
 * sidebarRight.openResource takeover: file links in DSH open through the host's
 * editor.openFile. Both openResource(address, options) and
 * openResourceIn(sessionId, address, options) are intercepted.
 * Page-to-host paths are always protocol paths (`/C:/…`, `//srv/…`); native
 * forms such as `C:\…` are converted before sending.
 */

const PREFIX = 'dsh-resource://file/'

interface ClientContext {
  get<T = unknown>(name: string): T | undefined
  effect?(fn: () => (() => void) | void): void
}

interface SessionSummary {
  readonly cwd?: string
}

interface Sessions {
  readonly list: { getSnapshot(): { readonly byId: Readonly<Record<string, SessionSummary>> } }
}

interface ResourceOptions {
  readonly params?: { readonly line?: number; readonly column?: number }
}

interface ResourceFace {
  openResource(address: string, options?: ResourceOptions): void
  openResourceIn?(sessionId: string, address: string, options?: ResourceOptions): void
}

/** `editor.openFile` params; the path is always in protocol form. */
export interface FileOpenParams {
  path: string
  line?: number
  column?: number
}

export function installFileOpen(ctx: ClientContext, bridge: PageBridge): void {
  if (!bridge.supports('editor.openFile')) return
  const face = ctx.get<ResourceFace>('sidebarRight')
  if (face === undefined) {
    console.debug('[dsh-studio-for-vscode] sidebarRight 未就绪，文件回 IDE 暂不可用')
    return
  }
  const sessions = ctx.get<Sessions>('sessions')

  const originalOpen = face.openResource
  const wrappedOpen = function (this: ResourceFace, address: string, options?: ResourceOptions): void {
    const params = decodeAddress(address, options, undefined, sessions)
    if (params === null) {
      originalOpen.call(this, address, options)
      return
    }
    try {
      bridge.request('editor.openFile', params).catch((error) => {
        console.warn('[dsh-studio-for-vscode] editor.openFile 失败，退回页面预览：', error)
        fallback(address, options)
      })
    } catch (error) {
      console.warn('[dsh-studio-for-vscode] editor.openFile 发送失败，退回页面预览：', error)
      fallback(address, options)
    }
    function fallback(target: string, opts?: ResourceOptions): void {
      try {
        originalOpen.call(face, target, opts)
      } catch (error) {
        console.warn('[dsh-studio-for-vscode] 文件预览回退失败：', error)
      }
    }
  }
  face.openResource = wrappedOpen

  const originalIn = face.openResourceIn
  let wrappedIn: ResourceFace['openResourceIn']
  if (typeof originalIn === 'function') {
    const original = originalIn
    wrappedIn = function (this: ResourceFace, sessionId: string, address: string, options?: ResourceOptions): void {
      const params = decodeAddress(address, options, sessionId, sessions)
      if (params === null) {
        original.call(this, sessionId, address, options)
        return
      }
      try {
        bridge.request('editor.openFile', params).catch((error) => {
          console.warn('[dsh-studio-for-vscode] editor.openFile 失败，退回页面预览：', error)
          original.call(face, sessionId, address, options)
        })
      } catch (error) {
        console.warn('[dsh-studio-for-vscode] editor.openFile 发送失败，退回页面预览：', error)
        original.call(face, sessionId, address, options)
      }
    }
    face.openResourceIn = wrappedIn
  }

  // Cleanup is best effort: ctx may already be disposed, and a failed registration must not affect other takeovers.
  try {
    ctx.effect?.(() => () => {
      if (face.openResource === wrappedOpen) face.openResource = originalOpen
      if (wrappedIn !== undefined && face.openResourceIn === wrappedIn) face.openResourceIn = originalIn
    })
  } catch (error) {
    console.debug('[dsh-studio-for-vscode] 文件回 IDE 清理注册跳过：', error)
  }
}

function decodeAddress(
  address: string,
  options: ResourceOptions | undefined,
  explicitSessionId: string | undefined,
  sessions: Sessions | undefined,
): FileOpenParams | null {
  if (typeof address !== 'string' || !address.startsWith(PREFIX)) return null
  const segments = address.slice(PREFIX.length).split('/')
  if (segments[0] !== 'session') return null
  const addressSessionId = decodeSegment(segments[1] ?? '')
  const sessionId = explicitSessionId ?? addressSessionId
  if (sessionId === '') return null
  const path = segments.slice(2).map(decodeSegment).join('/')
  // Directory addresses stay with the page.
  if (path === '' || path.endsWith('/')) return null
  const cwd = sessions?.list.getSnapshot().byId[sessionId]?.cwd
  return fileOpenParams(path, options, cwd)
}

/**
 * Pure conversion from an address path plus session cwd to `editor.openFile` params.
 * Relative paths are joined with cwd, then converted to a protocol path.
 * @returns null for directories or a relative path without cwd; the caller falls back to the page preview.
 */
export function fileOpenParams(
  path: string,
  options: ResourceOptions | undefined,
  cwd: string | undefined,
): FileOpenParams | null {
  if (path === '' || path.endsWith('/')) return null
  const absolute = isAbsolute(path) ? path : joinCwd(cwd, path)
  if (absolute === null) return null
  const line = positiveInt(options?.params?.line)
  const column = positiveInt(options?.params?.column)
  return {
    path: toProtocolPath(absolute),
    ...(line === undefined ? {} : { line }),
    ...(column === undefined ? {} : { column }),
  }
}

/** Convert native forms (`C:\…`, `\\srv\…`, `C:/…`) to protocol forms (`/C:/…`, `//srv/…`). */
export function toProtocolPath(input: string): string {
  const normalized = input.replace(/\\/g, '/')
  if (normalized.startsWith('//')) return normalized
  const drive = /^([A-Za-z]):(\/.*)?$/.exec(normalized)
  if (drive !== null) return `/${(drive[1] ?? '').toUpperCase()}:${drive[2] ?? '/'}`
  return normalized
}

function joinCwd(cwd: string | undefined, path: string): string | null {
  if (cwd === undefined || cwd === '') return null
  return `${cwd.replace(/[\\/]+$/, '')}/${path.replace(/^[\\/]+/, '')}`
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function isAbsolute(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(path)
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined
}
