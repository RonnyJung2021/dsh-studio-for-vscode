// State is shared through globalThis so the test and the bundled copy see the same object.
const state = (globalThis.__DSH_VSCODE_STUB__ ??= {
  isTelemetryEnabled: true,
  telemetryListeners: [],
  focused: true,
  windowListeners: [],
  config: new Map([['dsh.telemetry.enabled', true]]),
  configListeners: [],
  version: '1.90.0',
  language: 'zh-cn',
  workspaceFolders: [{ uri: { fsPath: '/tmp/dsh-stub-workspace' } }],
})

function disposable() {
  return { dispose() {} }
}

export const env = {
  get isTelemetryEnabled() {
    return state.isTelemetryEnabled
  },
  onDidChangeTelemetryEnabled(listener) {
    state.telemetryListeners.push(listener)
    return disposable()
  },
  get language() {
    return state.language
  },
}

export const window = {
  get state() {
    return { focused: state.focused }
  },
  onDidChangeWindowState(listener) {
    state.windowListeners.push(listener)
    return disposable()
  },
}

export const workspace = {
  get workspaceFolders() {
    return state.workspaceFolders
  },
  get workspaceFile() {
    return undefined
  },
  getConfiguration() {
    return {
      get(key, fallback) {
        // The adapter reads section keys; tests store full ids.
        const full = key.startsWith('dsh.') ? key : `dsh.${key}`
        if (state.config.has(full)) return state.config.get(full)
        return state.config.has(key) ? state.config.get(key) : fallback
      },
    }
  },
  onDidChangeConfiguration(listener) {
    state.configListeners.push(listener)
    return disposable()
  },
}

export const version = state.version

export default { env, window, workspace, version }
