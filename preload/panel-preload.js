'use strict'

const { contextBridge, ipcRenderer } = require('electron')

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {}
  const handler = (_event, payload) => callback(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('panelApi', {
  getSnapshot: () => ipcRenderer.invoke('panel:get-snapshot'),
  updateSettings: patch => ipcRenderer.invoke('panel:update-settings', patch),
  updateCharacter: (id, patch) => ipcRenderer.invoke('panel:update-character', id, patch),
  resetPosition: id => ipcRenderer.invoke('panel:reset-position', id),
  toggleHideAll: () => ipcRenderer.invoke('panel:toggle-hide-all'),
  toggleMuteAll: () => ipcRenderer.invoke('panel:toggle-mute-all'),
  toggleDnd: () => ipcRenderer.invoke('panel:toggle-dnd'),
  playClip: (id, clip) => ipcRenderer.invoke('panel:play-clip', id, clip),
  queryQuota: id => ipcRenderer.invoke('panel:query-quota', id),
  checkConnections: () => ipcRenderer.invoke('panel:check-connections'),
  getAppMetrics: () => ipcRenderer.invoke('panel:get-app-metrics'),

  // 第二阶段：DeepSeek API Key 安全管理 & 互动导演
  saveDeepSeekKey: apiKey => ipcRenderer.invoke('panel:deepseek-set-key', apiKey),
  clearDeepSeekKey: () => ipcRenderer.invoke('panel:deepseek-clear-key'),
  runScene: sceneId => ipcRenderer.invoke('panel:run-scene', sceneId),

  // 第三阶段：扩展功能
  clearChatHistory: charId => ipcRenderer.invoke('panel:chat-clear', charId || null),
  startOcr: () => ipcRenderer.invoke('panel:ocr-start'),
  recheckFps: () => ipcRenderer.invoke('panel:fps-recheck'),
  recheckExtensions: () => ipcRenderer.invoke('panel:extensions-recheck'),
  copyText: text => ipcRenderer.invoke('panel:copy-text', text),

  startFocus: () => ipcRenderer.invoke('panel:focus-start'),
  stopFocus: () => ipcRenderer.invoke('panel:focus-stop'),
  openChat: id => ipcRenderer.invoke('panel:open-chat', id),
  openLink: name => ipcRenderer.invoke('panel:open-link', name),
  checkUpdate: () => ipcRenderer.invoke('panel:check-update'),

  onRefresh: cb => subscribe('panel:refresh', cb),
  onRemindersChanged: cb => subscribe('reminders:changed', cb),
  onPositionChanged: cb => subscribe('pet:position-changed', cb),
  onSettingsChanged: cb => subscribe('settings:changed', cb),
  onSourcesChanged: cb => subscribe('sources:changed', cb),
  onPetStatusChanged: cb => subscribe('pet:status-changed', cb),
  onSceneHistoryChanged: cb => subscribe('director:history-changed', cb),
  onExtensionsStatusChanged: cb => subscribe('extensions:status-changed', cb),
})
