/**
 * Page plugin injection contract shared by the host proxy and the page.
 * Module and meta names must match the entries injected by the proxy.
 */
export const PAGE_MODULE_ID = 'dsh-studio-for-vscode-ide-page'
export const PAGE_META_NAME = 'dsh-studio-for-vscode-ide'
/**
 * IDE project path written into the page by the proxy, so unrelated workspaces
 * can be hidden by directory name before hello. When the meta is absent, the
 * page uses projectPath from the hello reply instead.
 */
export const PAGE_PROJECT_META_NAME = 'dsh-studio-for-vscode-ide-project'
export const PAGE_ROUTE = '/__dsh-studio-for-vscode/page.js'
export const PAGE_PROTOCOL_VERSION = 1
