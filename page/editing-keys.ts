import type { PageBridge } from './bridge'

/**
 * macOS Cmd+C/V/X/A takeover and synthesized paste.
 * Keydown takeover is macOS-only; clipboard.paste listeners are installed on every
 * platform because the shell forwards top-level paste through that event.
 * Listeners are installed once at window level and not through ctx.effect, since
 * DSH re-applies the client plugin within the same document.
 */

interface ClientContext {
  effect?(fn: () => (() => void) | void): void
}

interface ClipboardReadResult {
  readonly text?: string
  readonly images?: ReadonlyArray<{ readonly mime: string; readonly base64: string }>
}

interface EditingKeysState {
  listeners: boolean
  bridge?: PageBridge
  lastComposer: HTMLElement | null
}

const STATE_KEY = '__dshStudioEditingKeys'
const MAX_IMAGE_BYTES = 12 * 1024 * 1024

export function installEditingKeys(_ctx: ClientContext, bridge: PageBridge): void {
  if (window.parent === window) return

  const state = editingState()
  const previous = state.bridge
  state.bridge = bridge

  bridge.onEvent('clipboard.paste', (payload) => {
    // Ignore stale bridges so one paste inserts once.
    if (editingState().bridge !== bridge) return
    if (typeof payload !== 'object' || payload === null) return
    const data = payload as { text?: unknown; images?: unknown }
    const text = typeof data.text === 'string' ? data.text : ''
    const images = Array.isArray(data.images)
      ? data.images.filter(
          (item): item is { mime: string; base64: string } =>
            typeof item === 'object' &&
            item !== null &&
            typeof (item as { mime?: unknown }).mime === 'string' &&
            typeof (item as { base64?: unknown }).base64 === 'string',
        )
      : []
    if (text === '' && images.length === 0) return
    const files = images.map(
      (image) => new File([base64ToBytes(image.base64)], fileNameFor(image.mime), { type: image.mime }),
    )
    dispatchPaste(editableTarget(), text, files)
  })

  if (previous !== undefined && previous !== bridge) {
    try {
      previous.close()
    } catch {
    }
  }

  if (state.listeners) {
    console.info('[dsh-studio-for-vscode] 编辑键接管沿用了已安装的监听器')
    return
  }
  state.listeners = true

  // Keep listeners for the document lifetime; window state keeps them unique across applies.
  // Track the last composer on every platform: forwarded paste needs an insert target.
  document.addEventListener('focusin', onFocusIn, true)
  // Install keydown unconditionally: capabilities are empty before hello, so they are checked per key.
  window.addEventListener('keydown', onKeyDown, true)
  if (isMac()) {
    console.info('[dsh-studio-for-vscode] 编辑键接管已安装（macOS）')
  } else {
    // WSLg: native paste carries image/bmp or no image, so Ctrl+V uses the host clipboard.
    console.info('[dsh-studio-for-vscode] 编辑键接管已安装（非 macOS，仅宿主声明时接管 Ctrl+V）')
  }
}

function editingState(): EditingKeysState {
  const win = window as unknown as Record<string, unknown>
  let state = win[STATE_KEY] as EditingKeysState | undefined
  if (state === undefined) {
    state = { listeners: false, lastComposer: null }
    win[STATE_KEY] = state
  }
  return state
}

function onKeyDown(event: KeyboardEvent): void {
  const bridge = editingState().bridge
  if (bridge === undefined || !bridge.supports('clipboard.read')) return
  if (event.isComposing) return
  const active = document.activeElement
  const mac = isMac()
  if (mac) {
    if (!event.metaKey || event.ctrlKey || event.altKey) return
  } else {
    // On non-macOS only WSLg Ctrl+V is taken over; other editing gestures stay native.
    if (!bridge.supports('clipboard.hostPaste')) return
    if (!event.ctrlKey || event.metaKey || event.altKey) return
    if (event.key.toLowerCase() !== 'v') return
    if (active instanceof HTMLElement && isPlainTextInput(active)) return
    event.preventDefault()
    void pasteFromHost(bridge)
    return
  }
  // Leave plain inputs to native gestures; takeover targets the composer and transcript selections.
  if (active instanceof HTMLElement && isPlainTextInput(active)) return
  const key = event.key.toLowerCase()
  if (key === 'z') return
  if (key === 'c') {
    if (copySelection(bridge)) event.preventDefault()
    return
  }
  if (key === 'x') {
    if (cutSelection(bridge)) event.preventDefault()
    return
  }
  if (key === 'a') {
    if (selectAll()) event.preventDefault()
    return
  }
  if (key !== 'v') return
  event.preventDefault()
  void pasteFromHost(bridge)
}

function onFocusIn(event: FocusEvent): void {
  const target = event.target
  if (!(target instanceof Element)) return
  const composer = target.closest('[data-composer-input]')
  if (composer instanceof HTMLElement) editingState().lastComposer = composer
}

/**
 * The only Cmd+V entry: read the host clipboard directly. Inside the nested
 * cross-origin iframe, navigator.clipboard.read() is denied and
 * execCommand('paste') always returns false.
 */
async function pasteFromHost(bridge: PageBridge): Promise<void> {
  const target = editableTarget()
  if (target === null) return
  try {
    const result = await bridge.request<ClipboardReadResult>('clipboard.read', { kinds: ['text', 'image'] })
    const files = (result.images ?? [])
      .filter((image) => image.base64.length <= MAX_IMAGE_BYTES * 2)
      .map((image) => new File([base64ToBytes(image.base64)], fileNameFor(image.mime), { type: image.mime }))
    const text = result.text ?? ''
    if (text === '' && files.length === 0) {
      bridge.notify('clipboard.pasteFailed', { reason: 'empty' })
      return
    }
    // Focus may move while the host responds; retarget, then fall back to the original target.
    dispatchPaste(editableTarget() ?? target, text, files)
  } catch (error) {
    bridge.notify('clipboard.pasteFailed', { reason: 'failed', detail: String(error) })
  }
}

function copySelection(bridge: PageBridge): boolean {
  const text = window.getSelection()?.toString() ?? ''
  const outcome = execCopy()
  // A page copy handler already wrote rich text; do not overwrite it with plain text.
  if (outcome.event && text !== '') return true
  if (text !== '') {
    void bridge.request('clipboard.write', { text }).catch(() => undefined)
    return true
  }
  return outcome.ok
}

function execCopy(): { ok: boolean; event: boolean } {
  let event = false
  const onCopy = (): void => {
    event = true
  }
  document.addEventListener('copy', onCopy, true)
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  document.removeEventListener('copy', onCopy, true)
  return { ok, event }
}

function cutSelection(bridge: PageBridge): boolean {
  let ok = false
  try {
    ok = document.execCommand('cut')
  } catch {
    ok = false
  }
  if (ok) return true
  // Fallback can only copy, not delete page DOM; hand the selection to the host clipboard.
  return copySelection(bridge)
}

function selectAll(): boolean {
  try {
    if (document.execCommand('selectAll')) return true
  } catch {
  }
  try {
    const range = document.createRange()
    range.selectNodeContents(document.body)
    const selection = window.getSelection()
    if (selection === null) return false
    selection.removeAllRanges()
    selection.addRange(range)
    return true
  } catch {
    return false
  }
}

/** The only insertion path: a synthesized paste event. */
function dispatchPaste(target: HTMLElement | null, text: string, files: readonly File[]): void {
  if (target === null) return
  try {
    const data = new DataTransfer()
    data.setData('text/plain', text)
    for (const file of files) data.items.add(file)
    target.focus()
    target.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    )
  } catch (error) {
    console.warn('[dsh-studio-for-vscode] 合成 paste 失败：', error)
  }
}

function editableTarget(): HTMLElement | null {
  const active = document.activeElement
  if (active instanceof HTMLElement && isEditable(active)) return active
  const composer = document.querySelector('[data-composer-input]')
  if (composer instanceof HTMLElement) return composer
  return editingState().lastComposer
}

function isEditable(element: HTMLElement): boolean {
  const tag = element.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || element.isContentEditable
}

function isPlainTextInput(element: HTMLElement): boolean {
  const tag = element.tagName
  return (tag === 'INPUT' || tag === 'TEXTAREA') && !element.isContentEditable
}

function isMac(): boolean {
  // Prefer userAgentData: navigator.platform can be frozen to Linux in newer Electron.
  const uaData = (navigator as unknown as { userAgentData?: { platform?: string } }).userAgentData
  const platform = uaData?.platform ?? navigator.platform ?? ''
  const agent = navigator.userAgent ?? ''
  return /mac/i.test(platform) || /Macintosh/i.test(agent)
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function fileNameFor(mime: string): string {
  if (mime === 'image/jpeg') return 'pasted-image.jpg'
  if (mime === 'image/webp') return 'pasted-image.webp'
  if (mime === 'image/gif') return 'pasted-image.gif'
  return 'pasted-image.png'
}
