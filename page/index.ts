import { PageBridge, PROTOCOL_VERSION } from './bridge'
import { PAGE_META_NAME, PAGE_MODULE_ID, PAGE_PROJECT_META_NAME } from './contract'
import { installEditingKeys } from './editing-keys'
import { installExternalLinks } from './external-links'
import { installFileOpen } from './file-open'
import { installReference } from './reference'
import { installWorkspaceLock } from './workspace-lock'

const MODULE_ID = PAGE_MODULE_ID
const META_NAME = PAGE_META_NAME

interface ModuleLoader {
  load(module: { id: string; factory: (require: (id: string) => unknown) => unknown }): void
}

interface ClientContext {
  get<T = unknown>(name: string): T | undefined
  effect?(fn: () => (() => void) | void): void
  root?: ClientContext
}

declare global {
  interface Window {
    __ModuleLoader__?: ModuleLoader
  }
}

function projectPathFromMeta(): string | undefined {
  const meta = document.querySelector(`meta[name="${PAGE_PROJECT_META_NAME}"]`)
  const content = meta?.getAttribute('content') ?? ''
  return content.trim() === '' ? undefined : content
}

function guardInstallWorkspaceLock(ctx: ClientContext, projectPath: string | undefined): void {
  try {
    void installWorkspaceLock(ctx, projectPath).catch((error: unknown) => {
      console.warn('[dsh-studio-for-vscode] 工作区固定失败：', error)
    })
  } catch (error) {
    console.warn('[dsh-studio-for-vscode] 工作区固定失败：', error)
  }
}

function install(ctx: ClientContext): void {
  try {
    const meta = document.querySelector(`meta[name="${META_NAME}"]`)
    if (meta === null) {
      // Not behind this extension's proxy: exit silently.
      return
    }
    const content = meta.getAttribute('content') ?? ''
    const [nonce, protocolText] = content.split(':')
    if (nonce === undefined || nonce === '') return
    if (Number(protocolText) !== PROTOCOL_VERSION) {
      console.warn('[dsh-studio-for-vscode] 协议版本不匹配，停止接管')
      return
    }

    const bridge = new PageBridge(nonce, PROTOCOL_VERSION)
    // Install the workspace lock first, without waiting for hello, using the proxy-supplied project path.
    const projectPath = projectPathFromMeta()
    guardInstallWorkspaceLock(ctx, projectPath)
    // These four methods are declared; services are resolved lazily in the handlers.
    const referenceCapabilities = installReference(ctx, bridge)
    // Editing keys install early; host capabilities are re-checked per key after hello.
    installEditingKeys(ctx, bridge)
    bridge.start(referenceCapabilities)
    bridge.onOpen(() => {
      // Guard each takeover so one failure does not skip the rest.
      const guard = (label: string, run: () => void): void => {
        try {
          run()
        } catch (error) {
          console.warn(`[dsh-studio-for-vscode] ${label}失败：`, error)
        }
      }
      guard('工作区固定', () => {
        guardInstallWorkspaceLock(ctx, bridge.projectPath())
      })
      guard('文件回 IDE', () => installFileOpen(ctx, bridge))
      guard('外链接管', () => installExternalLinks(ctx, bridge))
      console.info('[dsh-studio-for-vscode] 桥已打开')
    })
    console.info('[dsh-studio-for-vscode] 页面插件已装载')
  } catch (error) {
    // The page plugin never breaks the page.
    console.warn('[dsh-studio-for-vscode] 装载失败：', error)
  }
}

if (typeof window !== 'undefined' && window.__ModuleLoader__ !== undefined) {
  window.__ModuleLoader__.load({
    id: MODULE_ID,
    factory: () => ({
      apply: (ctx: ClientContext) => install(ctx),
    }),
  })
}
