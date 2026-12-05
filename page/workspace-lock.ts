/**
 * Lock the DSH workspace list to the current IDE project:
 * - create and open a project workspace when none exists;
 * - switch to it when the current session lives elsewhere;
 * - keep only the project group visible and disable "add workspace" and the
 *   composer workspace picker.
 * The project group is found by service workspace id, then by row title equal to
 * the project directory name, then by the current session's group.
 */

const HIDE = 'dsh-studio-hide-workspace'
const DISABLED = 'dsh-studio-disabled-control'
const STYLE_ID = 'dsh-studio-workspace-lock'
const DEFAULT_TITLES = ['默认工作区', 'Default Workspace']
const DEFAULT_STORED_TITLE = 'default-workspace'
const ADD_LABELS = ['添加工作区', 'Add workspace']
const LOCKED_TITLE = '工作区固定到当前 IDE 项目'
const OBSERVE_DEBOUNCE_MS = 200
/** Service anchor: wait about 30s for slow first paint or late service registration. */
const SERVICE_ATTEMPTS = 60
const SERVICE_INTERVAL_MS = 500
/** Workspace creation retries idempotently, then gives up instead of hitting the host every 500ms. */
const CREATE_ATTEMPTS = 3
const SWITCH_ATTEMPTS = 6

interface ClientContext {
  get<T = unknown>(name: string): T | undefined
  /** Cordis root context; child ctx can be disposed once this plugin entry is reclaimed. */
  root?: ClientContext
  effect?(fn: () => (() => void) | void): void
}

interface WorkspaceItem {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  readonly sessionIds?: readonly string[]
}

interface Workspaces {
  readonly list: {
    getSnapshot(): { readonly items: readonly WorkspaceItem[] }
    subscribe?(listener: () => void): () => void
  }
  create(input: { path: string }): Promise<WorkspaceItem>
}

interface UiWorkspace {
  openWorkspace(workspaceId: string): Promise<void>
}

interface SessionSummary {
  readonly cwd?: string
  readonly retainedBy?: Readonly<Record<string, number>>
}

interface Sessions {
  readonly list: {
    getSnapshot(): {
      readonly ids: readonly string[]
      readonly byId: Readonly<Record<string, SessionSummary>>
    }
  }
}

export async function installWorkspaceLock(ctx: ClientContext, projectPath: string | undefined): Promise<void> {
  if (projectPath === undefined || projectPath.trim() === '') return
  if (installed) return
  installed = true
  projectPathValue = projectPath
  projectBasename = basenameOf(projectPath)
  installStyle()
  // Apply the title-based lock first so unrelated workspaces stay hidden before services arrive.
  applyDomLock()
  watchDom()
  // Services only refine the anchor and switch workspaces; the DOM lock does not depend on them.
  serviceCtx = serviceContext(ctx)
  void alignWorkspace(serviceCtx, projectPath)
}

let installed = false
let serviceCtx: ClientContext | undefined
let projectPathValue = ''
let projectBasename = ''
let projectWorkspaceId: string | undefined
let workspaceListSubscribed = false
let aligning = false
let createAttempts = 0
let defaultWorkspaceIds: readonly string[] = []
const hidden = new Set<HTMLElement>()
let lastReport = ''

function serviceContext(ctx: ClientContext): ClientContext {
  try {
    const root = ctx.root
    return root === undefined || root === ctx ? ctx : root
  } catch {
    return ctx
  }
}

async function alignWorkspace(ctx: ClientContext, projectPath: string): Promise<void> {
  if (aligning) return
  aligning = true
  let lastWarning = ''
  try {
    for (let attempt = 0; attempt < SERVICE_ATTEMPTS; attempt += 1) {
      try {
        if (await anchorFromServices(ctx, projectPath)) return
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message !== lastWarning) {
          lastWarning = message
          console.warn('[dsh-studio-for-vscode] 工作区对齐跳过：', error)
        }
      }
      await delay(attempt === 0 ? 100 : SERVICE_INTERVAL_MS)
    }
    console.warn('[dsh-studio-for-vscode] 工作区服务一直不可用：只按标题隐藏无关工作区')
  } finally {
    aligning = false
  }
}

async function anchorFromServices(ctx: ClientContext, projectPath: string): Promise<boolean> {
  const workspaces = safeGet<Workspaces>(ctx, 'workspaces')
  if (workspaces === undefined) return false
  const items = workspaces.list.getSnapshot().items
  defaultWorkspaceIds = items.filter((item) => item.title === DEFAULT_STORED_TITLE).map((item) => item.workspaceId)
  const matched = items.find((item) => samePath(item.path, projectPath))
  if (matched !== undefined) {
    applyAnchor(matched.workspaceId)
    watchWorkspaceList(workspaces)
    await switchToProject(ctx, workspaces, projectPath)
    return true
  }
  if (createAttempts >= CREATE_ATTEMPTS) return false
  createAttempts += 1
  const created = await workspaces.create({ path: projectPath })
  if (created.workspaceId !== '') applyAnchor(created.workspaceId)
  watchWorkspaceList(workspaces)
  await switchToProject(ctx, workspaces, projectPath)
  return projectWorkspaceId !== undefined
}

function applyAnchor(workspaceId: string): void {
  if (workspaceId === '') return
  projectWorkspaceId = workspaceId
  applyDomLock()
}

function watchWorkspaceList(workspaces: Workspaces): void {
  if (workspaceListSubscribed) return
  workspaceListSubscribed = true
  try {
    workspaces.list.subscribe?.(() => {
      const items = workspaces.list.getSnapshot().items
      defaultWorkspaceIds = items.filter((item) => item.title === DEFAULT_STORED_TITLE).map((item) => item.workspaceId)
      if (projectWorkspaceId !== undefined && !items.some((item) => item.workspaceId === projectWorkspaceId)) {
        projectWorkspaceId = undefined
      }
      applyDomLock()
      if (projectWorkspaceId === undefined && serviceCtx !== undefined && projectPathValue !== '' && !aligning) {
        void alignWorkspace(serviceCtx, projectPathValue)
      }
    })
  } catch {
  }
}

async function switchToProject(ctx: ClientContext, workspaces: Workspaces, projectPath: string): Promise<void> {
  const workspaceId = projectWorkspaceId
  if (workspaceId === undefined) return
  const uiWorkspace = safeGet<UiWorkspace>(ctx, 'uiWorkspace')
  const sessions = safeGet<Sessions>(ctx, 'sessions')
  if (uiWorkspace === undefined || sessions === undefined) return
  // DSH may select another session or workspace first; retry until the project workspace is active.
  for (let attempt = 0; attempt < SWITCH_ATTEMPTS; attempt += 1) {
    if (isProjectSession(sessions, workspaces, projectPath)) return
    try {
      await uiWorkspace.openWorkspace(workspaceId)
    } catch (error) {
      console.warn('[dsh-studio-for-vscode] 切换项目工作区失败：', error)
      return
    }
    await delay(700)
  }
  console.warn('[dsh-studio-for-vscode] 没有切到项目工作区：只保留左侧列表锁定')
}

function safeGet<T>(ctx: ClientContext, name: string): T | undefined {
  try {
    return ctx.get<T>(name)
  } catch {
    return undefined
  }
}

function isProjectSession(sessions: Sessions, workspaces: Workspaces, projectPath: string): boolean {
  const list = sessions.list.getSnapshot()
  const currentId = list.ids.find((id) => (list.byId[id]?.retainedBy?.mainView ?? 0) > 0)
  if (currentId === undefined) return false
  const summary = list.byId[currentId]
  if (summary?.cwd !== undefined && samePath(summary.cwd, projectPath)) return true
  const owner = workspaces.list.getSnapshot().items.find((item) => item.sessionIds?.includes(currentId) === true)
  return owner !== undefined && samePath(owner.path, projectPath)
}

function installStyle(): void {
  if (document.getElementById(STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
    .${HIDE} { display: none !important; }
    .${DISABLED} {
      opacity: 0.45 !important;
      filter: grayscale(1);
      pointer-events: none !important;
      cursor: default !important;
      user-select: none;
    }
  `
  document.head.appendChild(style)
}

function applyDomLock(): void {
  for (const element of document.querySelectorAll<HTMLElement>(
    'button[aria-label="添加工作区"], button[aria-label="Add workspace"], ' +
      'button[aria-label="选择工作区"], button[aria-label="Choose workspace"]',
  )) {
    const label = element.getAttribute('aria-label') ?? ''
    disable(element, ADD_LABELS.includes(label) ? `${LOCKED_TITLE}（不能新增）` : LOCKED_TITLE)
  }
  hideForeignWorkspaceGroups()
}

function disable(element: HTMLElement, title: string): void {
  element.classList.add(DISABLED)
  if (element.getAttribute('aria-disabled') !== 'true') element.setAttribute('aria-disabled', 'true')
  if (element.getAttribute('tabindex') !== '-1') element.setAttribute('tabindex', '-1')
  if (element.title !== title) element.title = title
}

function hideForeignWorkspaceGroups(): void {
  const rows: Array<{ row: HTMLElement; key: string; title: string }> = []
  for (const row of document.querySelectorAll<HTMLElement>('[data-row-key^="workspace:"]')) {
    rows.push({ row, key: row.dataset.rowKey ?? '', title: rowTitle(row) })
  }
  const hiddenKeys = planHiddenWorkspaces(rows, {
    workspaceId: projectWorkspaceId,
    basename: projectBasename,
    currentWorkspaceId: selectedWorkspaceId(),
    defaultWorkspaceIds,
  })
  const wanted = new Set<HTMLElement>()
  const kept = new Set<HTMLElement>()
  for (const { row, key } of rows) {
    // The header, its sessions and "show more" share one groupSection, so hide the whole section.
    const section = groupSectionOf(row) ?? row
    if (hiddenKeys.has(key)) wanted.add(section)
    else if (!wanted.has(section)) kept.add(section)
  }
  // Nested workspaces: never hide an ancestor of a kept group, or the project group disappears too.
  for (const section of kept) {
    for (let node = section.parentElement; node !== null; node = node.parentElement) {
      if (wanted.delete(node)) node.classList.remove(HIDE)
    }
  }
  for (const element of wanted) element.classList.add(HIDE)
  for (const element of [...hidden]) {
    if (wanted.has(element)) continue
    element.classList.remove(HIDE)
    hidden.delete(element)
  }
  for (const element of wanted) hidden.add(element)
  reportLockState(hiddenKeys.size, rows.length)
}

/**
 * Decide which workspace rows to hide. The anchor falls back in order: a known
 * service workspace id, then row titles matching the project directory name,
 * then the current session's group, then default workspaces only.
 */
export interface WorkspaceRowFacts {
  /** Row `data-row-key`, shaped `workspace:<workspaceId>`; the ungrouped bucket is `workspace:`. */
  readonly key: string
  readonly title: string
}

export interface LockAnchor {
  readonly workspaceId: string | undefined
  /** Project directory name; used for the row-title fallback. */
  readonly basename: string
  readonly currentWorkspaceId: string | undefined
  /** Default workspace ids; their display titles vary by locale. */
  readonly defaultWorkspaceIds?: readonly string[]
}

export function planHiddenWorkspaces(
  rows: readonly WorkspaceRowFacts[],
  anchor: LockAnchor,
): Set<string> {
  const hiddenKeys = new Set<string>()
  if (anchor.workspaceId !== undefined && anchor.workspaceId !== '') {
    for (const row of rows) {
      if (workspaceIdOf(row.key) !== anchor.workspaceId) hiddenKeys.add(row.key)
    }
    return hiddenKeys
  }
  const wantedTitle = normalizeTitle(anchor.basename)
  if (wantedTitle !== '') {
    const matching = rows.filter((row) => normalizeTitle(row.title) === wantedTitle)
    if (matching.length > 0) {
      const keep = new Set(matching.map((row) => row.key))
      for (const row of rows) {
        if (!keep.has(row.key)) hiddenKeys.add(row.key)
      }
      return hiddenKeys
    }
  }
  const current = anchor.currentWorkspaceId
  if (current !== undefined && current !== '') {
    for (const row of rows) {
      if (workspaceIdOf(row.key) !== current) hiddenKeys.add(row.key)
    }
    return hiddenKeys
  }
  const defaults = new Set(anchor.defaultWorkspaceIds ?? [])
  for (const row of rows) {
    const id = workspaceIdOf(row.key)
    if (defaults.has(id) || DEFAULT_TITLES.includes(row.title)) hiddenKeys.add(row.key)
  }
  return hiddenKeys
}

export function basenameOf(path: string): string {
  const normalized = normalize(path)
  const trimmed = normalized.replace(/\/+$/, '')
  if (trimmed === '' || /^[A-Za-z]:$/.test(trimmed)) return ''
  const index = trimmed.lastIndexOf('/')
  return index < 0 ? trimmed : trimmed.slice(index + 1)
}

function workspaceIdOf(key: string): string {
  return key.startsWith('workspace:') ? key.slice('workspace:'.length) : ''
}

function rowTitle(row: HTMLElement): string {
  const title = row.querySelector<HTMLElement>('[class*="_title"]')
  return (title?.textContent ?? row.textContent ?? '').trim()
}

/** Workspace of the selected session; DSH marks the row with `aria-selected="true"`. */
function selectedWorkspaceId(): string | undefined {
  const selected = document.querySelector<HTMLElement>('[data-row-key^="session:"][aria-selected="true"]')
  if (selected === null) return undefined
  const section = selected.closest<HTMLElement>('[class*="groupSection"]')
  const row = section?.querySelector<HTMLElement>('[data-row-key^="workspace:"]')
  const id = workspaceIdOf(row?.dataset.rowKey ?? '')
  return id === '' ? undefined : id
}

/**
 * Find the whole group element for a workspace row. DSH groups are
 * `div.groupSection`; CSS module class names carry hashes, so match by substring.
 */
function groupSectionOf(row: HTMLElement): HTMLElement | null {
  const section = row.closest<HTMLElement>('[class*="groupSection"]')
  if (section !== null) return section
  const list = row.closest<HTMLElement>('[role="tree"]')
  if (list === null) return null
  let current = row.parentElement
  while (current !== null && current.parentElement !== list) current = current.parentElement
  return current
}

function reportLockState(hiddenCount: number, rowCount: number): void {
  if (rowCount === 0) return
  const anchor =
    projectWorkspaceId !== undefined
      ? `id=${projectWorkspaceId}`
      : projectBasename !== ''
        ? `title=${projectBasename}`
        : 'none'
  const summary = `${anchor} hidden=${hiddenCount}/${rowCount}`
  if (summary === lastReport) return
  lastReport = summary
  console.info(`[dsh-studio-for-vscode] 工作区锁定 ${summary}`)
}

let observed = false

function watchDom(): void {
  if (observed) return
  observed = true
  let scheduled: number | undefined
  const schedule = (): void => {
    if (scheduled !== undefined) return
    scheduled = window.setTimeout(() => {
      scheduled = undefined
      applyDomLock()
    }, OBSERVE_DEBOUNCE_MS)
  }
  // Observe class too: React re-renders drop the added classes and would unlock the list.
  new MutationObserver(schedule).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'data-row-key', 'aria-selected'],
  })
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => window.setTimeout(resolve, ms))
}

function samePath(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return false
  return normalize(left) === normalize(right)
}

function normalize(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '')
}

function normalizeTitle(title: string): string {
  return title.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
}
