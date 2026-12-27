import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

// Sandboxed: only contextBridge and ipcRenderer are available here, and nothing else
// should be — everything that touches the system goes through the main process.

const on = <T>(channel: string, cb: (payload: T) => void): (() => void) => {
  const handler = (_e: IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('trymydev', {
  platform: process.platform,
  list: () => ipcRenderer.invoke('apps:list'),
  addApp: (input: string, manifest?: string) => ipcRenderer.invoke('apps:add', input, manifest),
  removeApp: (appId: string) => ipcRenderer.invoke('apps:remove', appId),
  folders: (appId: string) => ipcRenderer.invoke('apps:folders', appId),
  chooseFolder: (appId: string, id: string) => ipcRenderer.invoke('apps:chooseFolder', appId, id),
  useFolder: (appId: string, id: string, which: string) => ipcRenderer.invoke('apps:useFolder', appId, id, which),
  addBranch: (appId: string, input: string) => ipcRenderer.invoke('branches:add', appId, input),
  pickRepository: () => ipcRenderer.invoke('dialog:pickRepository'),
  removeBranch: (key: string) => ipcRenderer.invoke('branches:remove', key),
  start: (key: string) => ipcRenderer.invoke('branches:start', key),
  cancel: (key: string) => ipcRenderer.invoke('branches:cancel', key),
  refresh: (appId?: string, automatic?: boolean) => ipcRenderer.invoke('branches:refresh', appId, automatic),
  shortcut: (key: string) => ipcRenderer.invoke('branches:shortcut', key),
  hasShortcut: (key: string) => ipcRenderer.invoke('branches:hasShortcut', key),
  removeShortcut: (key: string) => ipcRenderer.invoke('branches:removeShortcut', key),
  qrImage: (text: string) => ipcRenderer.invoke('qr:image', text),
  reportStart: (key: string) => ipcRenderer.invoke('report:start', key),
  reportPreview: (key: string, description: string) => ipcRenderer.invoke('report:preview', key, description),
  reportSave: (key: string, description: string, screenshot: boolean) => ipcRenderer.invoke('report:save', key, description, screenshot),
  reportClose: (key: string) => ipcRenderer.invoke('report:close', key),
  failurePreview: (key: string) => ipcRenderer.invoke('report:failurePreview', key),
  failureSave: (key: string) => ipcRenderer.invoke('report:failureSave', key),
  openIssue: (key: string) => ipcRenderer.invoke('report:openIssue', key),
  version: () => ipcRenderer.invoke('app:version'),
  update: () => ipcRenderer.invoke('update:get'),
  updateLater: () => ipcRenderer.invoke('update:later'),
  takeLink: () => ipcRenderer.invoke('link:take'),
  copySystemInfo: () => ipcRenderer.invoke('app:copySystemInfo'),
  applyFix: (key: string, fix: string) => ipcRenderer.invoke('tools:install', key, fix),
  manifest: (appId: string, key?: string) => ipcRenderer.invoke('manifest:get', appId, key),
  setManifest: (appId: string, text: string | null) => ipcRenderer.invoke('manifest:set', appId, text),
  saveManifest: (text: string) => ipcRenderer.invoke('manifest:save', text),
  approve: (appId: string, hash: string, key: string) =>
    ipcRenderer.invoke('manifest:approve', appId, hash, key),
  usage: () => ipcRenderer.invoke('storage:usage'),
  prune: () => ipcRenderer.invoke('storage:prune'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setGithubToken: (token: string | null) => ipcRenderer.invoke('settings:setGithubToken', token),
  setPreference: (name: string, value: boolean) => ipcRenderer.invoke('settings:setPreference', name, value),
  setTheme: (theme: string) => ipcRenderer.invoke('settings:setTheme', theme),
  renewAgentToken: () => ipcRenderer.invoke('settings:renewAgentToken'),
  pull: (key: string) => ipcRenderer.invoke('pull:get', key),
  pullCheck: (key: string, task: string, done: boolean) => ipcRenderer.invoke('pull:check', key, task, done),
  pullRefresh: (key: string) => ipcRenderer.invoke('pull:refresh', key),
  openLogs: (appId: string, key: string) => ipcRenderer.invoke('branches:openLogs', appId, key),
  openAppLog: () => ipcRenderer.invoke('app:openLog'),
  reportError: (message: string) => ipcRenderer.invoke('app:reportError', message),
  showItem: (path: string) => ipcRenderer.invoke('shell:showItem', path),
  openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url),
  copy: (text: string) => ipcRenderer.invoke('app:copy', text),
  externalClients: () => ipcRenderer.invoke('external:clients'),
  copyClientConfig: (id: string) => ipcRenderer.invoke('external:copy', id),
  onStep: (cb: (p: unknown) => void) => on('job:step', cb),
  onLog: (cb: (p: unknown) => void) => on('job:log', cb),
  onError: (cb: (p: unknown) => void) => on('job:error', cb),
  onApproval: (cb: (p: unknown) => void) => on('job:approval', cb),
  onUpdated: (cb: (p: unknown) => void) => on('branch:updated', cb),
  onRemote: (cb: (p: unknown) => void) => on('branch:remote', cb),
  onLink: (cb: (p: unknown) => void) => on('link:open', cb),
})
