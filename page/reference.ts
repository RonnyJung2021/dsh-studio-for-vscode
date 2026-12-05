import type { PageBridge } from './bridge'

/**
 * Right-click references become chips in the session composer.
 * Services are resolved lazily through ctx.get(), so a missing service does not
 * block the plugin.
 */

const SOURCE = 'dsh-studio-for-vscode'

interface ClientContext {
  get<T = unknown>(name: string): T | undefined
  effect?(fn: () => (() => void) | void): void
}

interface SessionReference {
  readonly binding: { readonly ctx: ClientContext }
}

interface SessionSummary {
  readonly id: string
  readonly cwd?: string
  readonly retainedBy?: Readonly<Record<string, number>>
}

interface SessionList {
  readonly ids: readonly string[]
  readonly byId: Readonly<Record<string, SessionSummary>>
}

interface Sessions {
  readonly list: { getSnapshot(): SessionList }
  create(opts?: { workspaceId?: string; cwd?: string }): Promise<string>
  using<T>(target: string, options: { source: string }, operation: (reference: SessionReference) => T | Promise<T>): Promise<T>
}

interface InputState {
  readonly draft: string
  readonly draftRev: number
  readonly phase: string
  readonly occurrences: readonly Occurrence[]
}

interface InputActions {
  captureInsertion?(): TokenSpan
}

interface SessionInput {
  readonly state: { getSnapshot(): InputState }
  /** Public action face of the input, providing a caret span in detect coordinates. */
  readonly actions?: InputActions
  insertReference(reference: ReferenceInsert, span: TokenSpan): boolean
}

interface Occurrence {
  /** Chip start offset in the clipboard projection. */
  readonly offset: number
  /** Chip length in the clipboard projection (model path); always 1 in the detect projection. */
  readonly length: number
}

interface Conversation {
  readonly input: { for(ctx: ClientContext): SessionInput }
}

interface InputTriggerSource {
  readonly trigger: '@'
  readonly name: string
  readonly order: number
  readonly showGroupTitle: boolean
  candidates(): Promise<readonly unknown[]>
  onPick(): undefined
  readonly codec: {
    clipboardText(ref: string): string
    serialize(ref: string, signal: AbortSignal): Promise<string>
  }
}

interface InputTriggers {
  registerSource(source: InputTriggerSource): () => void
}

interface UiWorkspace {
  openSession(sessionId: string): void
}

interface WorkspaceItem {
  readonly workspaceId: string
  readonly path: string
  readonly sessionIds: readonly string[]
}

interface Workspaces {
  readonly list: { getSnapshot(): { readonly items: readonly WorkspaceItem[] } }
}

interface ReferenceInsert {
  readonly source: string
  readonly ref: string
  readonly label: string
  readonly appearance?: 'file' | 'folder'
  readonly clipboardText: string
}

interface TokenSpan {
  readonly start: number
  readonly end: number
  readonly draftRev: number
}

interface Target {
  readonly kind: 'file' | 'range' | 'folder'
  readonly path: string
  readonly startLine?: number
  readonly startColumn?: number
  readonly endLine?: number
  readonly endColumn?: number
}

/** Returns the method names this module handles, for the hello capabilities. */
export function installReference(ctx: ClientContext, bridge: PageBridge): string[] {
  let sourceRegistered = false

  const ensureSource = (): boolean => {
    if (sourceRegistered) return true
    const triggers = ctx.get<InputTriggers>('inputTriggers')
    if (triggers === undefined) return false
    try {
      triggers.registerSource({
        trigger: '@',
        name: SOURCE,
        order: 100,
        showGroupTitle: false,
        candidates: () => Promise.resolve([]),
        onPick: () => undefined,
        codec: {
          clipboardText: (ref) => ref,
          serialize: (ref) => Promise.resolve(ref),
        },
      })
      sourceRegistered = true
      return true
    } catch (error) {
      console.warn('[dsh-studio-for-vscode] registerSource 失败：', error)
      return true
    }
  }

  // Services may not be ready at apply time; registration is best effort and handlers resolve them.
  ensureSource()

  bridge.handle('session.current', () => ({ sessionId: currentSessionId(requireSessions(ctx)) }))
  bridge.handle('session.create', async (params) => {
    const sessions = requireSessions(ctx)
    const projectPath = stringField(params, 'projectPath')
    const sessionId = await createSession(
      sessions,
      ctx.get<Workspaces>('workspaces'),
      currentSessionId(sessions),
      projectPath,
    )
    return { sessionId }
  })
  bridge.handle('session.select', (params) => {
    const sessionId = stringField(params, 'sessionId')
    if (sessionId === undefined) throw new Error('sessionId 必须是字符串')
    ctx.get<UiWorkspace>('uiWorkspace')?.openSession(sessionId)
    return {}
  })
  bridge.handle('reference.insert', async (params) => {
    const sessions = requireSessions(ctx)
    const conversation = requireConversation(ctx)
    ensureSource()
    return insertReferences(sessions, conversation, params)
  })

  // Declare capabilities regardless of current service availability; handlers return E_NOT_READY.
  return ['session.current', 'session.create', 'session.select', 'reference.insert']
}

function requireSessions(ctx: ClientContext): Sessions {
  const sessions = ctx.get<Sessions>('sessions')
  if (sessions === undefined) throw new Error('E_NOT_READY: sessions 服务尚未就绪')
  return sessions
}

function requireConversation(ctx: ClientContext): Conversation {
  const conversation = ctx.get<Conversation>('conversation')
  if (conversation === undefined) throw new Error('E_NOT_READY: conversation 服务尚未就绪')
  return conversation
}

function currentSessionId(sessions: Sessions): string | null {
  const list = sessions.list.getSnapshot()
  for (const id of list.ids) {
    const summary = list.byId[id]
    if (summary === undefined) continue
    if ((summary.retainedBy?.mainView ?? 0) > 0) return id
  }
  return null
}

async function createSession(
  sessions: Sessions,
  workspaces: Workspaces | undefined,
  currentId: string | null,
  projectPath: string | undefined,
): Promise<string> {
  const workspaceId = findWorkspaceId(workspaces, currentId, projectPath)
  if (workspaceId !== undefined) return sessions.create({ workspaceId })
  if (projectPath !== undefined) return sessions.create({ cwd: projectPath })
  return sessions.create({})
}

/** Pick the workspace by current session, then by exact project path. */
function findWorkspaceId(workspaces: Workspaces | undefined, currentId: string | null, projectPath: string | undefined): string | undefined {
  const items = workspaces?.list.getSnapshot().items ?? []
  if (items.length === 0) return undefined
  if (currentId !== null) {
    const owner = items.find((item) => item.sessionIds.includes(currentId))
    if (owner !== undefined) return owner.workspaceId
  }
  if (projectPath !== undefined) {
    const normalized = trimTrailingSlash(projectPath)
    const exact = items.find((item) => trimTrailingSlash(item.path) === normalized)
    if (exact !== undefined) return exact.workspaceId
  }
  return undefined
}

async function insertReferences(
  sessions: Sessions,
  conversation: Conversation,
  params: unknown,
): Promise<{ added: number; skipped: number }> {
  const sessionId = stringField(params, 'sessionId')
  if (sessionId === undefined) throw new Error('sessionId 必须是字符串')
  const rawTargets = arrayField(params, 'targets')
  if (rawTargets === undefined) throw new Error('targets 必须是数组')

  return sessions.using(sessionId, { source: SOURCE }, async (reference) => {
    const input = conversation.input.for(reference.binding.ctx)
    const seen = new Set<string>()
    let added = 0
    let skipped = 0
    for (const raw of rawTargets) {
      const target = normalizeTarget(raw)
      if (target === null) {
        skipped += 1
        continue
      }
      const model = modelForm(target)
      if (seen.has(model)) {
        skipped += 1
        continue
      }
      seen.add(model)
      if (insertChip(input, chipOf(target, model))) added += 1
      else skipped += 1
    }
    return { added, skipped }
  })
}

/**
 * Prefer the caret reported by the input, then retry at the draft end.
 * insertReference spans use detect coordinates (each chip is one U+FFFC), while
 * InputState.draft uses clipboard coordinates (chips expand to model paths), so
 * draft.length is not a valid offset after the first insertion.
 */
function insertChip(input: SessionInput, chip: ReferenceInsert): boolean {
  const captured = capturedInsertionSpan(input)
  if (captured !== undefined) {
    try {
      if (input.insertReference(chip, captured)) return true
    } catch {
    }
  }
  // Fall back to the draft-end span, refetching the snapshot on retry.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      if (input.insertReference(chip, draftEndSpan(input))) return true
    } catch {
    }
  }
  return false
}

/** Caret span from the input action face; a selection collapses to its end. */
function capturedInsertionSpan(input: SessionInput): TokenSpan | undefined {
  try {
    const captured = input.actions?.captureInsertion?.()
    if (captured === undefined || !isInsertionSpan(captured)) return undefined
    return { start: captured.end, end: captured.end, draftRev: captured.draftRev }
  } catch {
    return undefined
  }
}

function isInsertionSpan(value: TokenSpan): boolean {
  return (
    Number.isInteger(value.start) &&
    Number.isInteger(value.end) &&
    Number.isInteger(value.draftRev) &&
    value.start >= 0 &&
    value.end >= value.start
  )
}

/** Detect coordinates at the draft end, refreshed from a fresh snapshot. */
function draftEndSpan(input: SessionInput): TokenSpan {
  const snapshot = input.state.getSnapshot()
  const at = detectDraftLength(snapshot)
  return { start: at, end: at, draftRev: snapshot.draftRev }
}

/** Clipboard length to detect length: each expanded chip counts as one character. */
function detectDraftLength(snapshot: InputState): number {
  let length = snapshot.draft.length
  for (const occurrence of snapshot.occurrences ?? []) {
    length -= Math.max(0, occurrence.length - 1)
  }
  return Math.max(0, length)
}

function normalizeTarget(value: unknown): Target | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const kind = record.kind
  const path = typeof record.path === 'string' ? record.path : undefined
  if (path === undefined || path === '') return null
  if (kind === 'file') return { kind: 'file', path }
  if (kind === 'folder') return { kind: 'folder', path: ensureTrailingSlash(path) }
  if (kind === 'range') {
    const startLine = positiveInt(record.startLine)
    const endLine = positiveInt(record.endLine)
    if (startLine === undefined || endLine === undefined) return null
    return {
      kind: 'range',
      path,
      startLine,
      startColumn: positiveInt(record.startColumn),
      endLine,
      endColumn: positiveInt(record.endColumn),
    }
  }
  return null
}

function modelForm(target: Target): string {
  if (target.kind === 'folder') return ensureTrailingSlash(target.path)
  if (target.kind === 'range') return `${target.path}:${target.startLine}-${target.endLine}`
  return target.path
}

function chipOf(target: Target, model: string): ReferenceInsert {
  const base = basename(target.path)
  const appearance = target.kind === 'folder' ? 'folder' : 'file'
  const label =
    target.kind === 'range'
      ? `${base}:${target.startLine}-${target.endLine}`
      : target.kind === 'folder'
        ? `${base}/`
        : base
  return { source: SOURCE, ref: model, label, appearance, clipboardText: model }
}

function basename(path: string): string {
  const normalized = path.replace(/\/+$/, '')
  const index = normalized.lastIndexOf('/')
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

function ensureTrailingSlash(path: string): string {
  return path.endsWith('/') ? path : `${path}/`
}

function trimTrailingSlash(path: string): string {
  return path.replace(/\/+$/, '')
}

function stringField(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const field = (value as Record<string, unknown>)[key]
  return typeof field === 'string' ? field : undefined
}

function arrayField(value: unknown, key: string): readonly unknown[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const field = (value as Record<string, unknown>)[key]
  return Array.isArray(field) ? field : undefined
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined
}
