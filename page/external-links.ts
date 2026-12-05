import type { PageBridge } from './bridge'

/**
 * window.open / http(s) links open in the system browser. Only http(s) is
 * handled; a failed request logs a warning and does not fall back to window.open.
 */

interface ClientContext {
  effect?(fn: () => (() => void) | void): void
}

export function installExternalLinks(ctx: ClientContext, bridge: PageBridge): void {
  if (!bridge.supports('editor.openUrl')) return

  const originalOpen = window.open
  const wrappedOpen = function (url?: string | URL, target?: string, features?: string): Window | null {
    const href = typeof url === 'string' ? url : url instanceof URL ? url.toString() : ''
    if (isHttp(href)) {
      void bridge.request('editor.openUrl', { url: href }).catch((error) => {
        console.warn('[dsh-studio-for-vscode] openUrl 失败：', error)
      })
      return null
    }
    return originalOpen.call(window, url as string | undefined, target, features)
  }
  window.open = wrappedOpen

  const onClick = (event: MouseEvent): void => {
    if (event.defaultPrevented || event.button !== 0) return
    const target = event.target
    if (!(target instanceof Element)) return
    const anchor = target.closest('a[href]')
    if (!(anchor instanceof HTMLAnchorElement)) return
    const href = anchor.href
    if (!isHttp(href)) return
    event.preventDefault()
    event.stopPropagation()
    void bridge.request('editor.openUrl', { url: href }).catch((error) => {
      console.warn('[dsh-studio-for-vscode] openUrl 失败：', error)
    })
  }
  document.addEventListener('click', onClick, true)

  try {
    ctx.effect?.(() => () => {
      window.open = originalOpen
      document.removeEventListener('click', onClick, true)
    })
  } catch (error) {
    console.debug('[dsh-studio-for-vscode] 外链清理注册跳过：', error)
  }
}

function isHttp(value: string): boolean {
  if (value === '') return false
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}
