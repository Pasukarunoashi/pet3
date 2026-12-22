'use strict'

const { contextBridge, ipcRenderer } = require('electron')

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {}
  const handler = (_event, payload) => callback(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('petApi', {
  getInit: id => ipcRenderer.invoke('pet:get-init', id),
  setIgnoreMouse: ignore => ipcRenderer.send('pet:set-ignore-mouse', Boolean(ignore)),
  startDrag: () => ipcRenderer.send('pet:drag-start'),
  moveDrag: () => ipcRenderer.send('pet:drag-move'),
  endDrag: () => ipcRenderer.send('pet:drag-end'),
  showContextMenu: () => ipcRenderer.send('pet:context-menu'),
  openChat: () => ipcRenderer.send('pet:open-chat'),
  reportStatus: status => ipcRenderer.send('pet:report-status', status),
  reportEvent: payload => ipcRenderer.send('pet:event', payload),
  reportSceneClipEnded: payload => ipcRenderer.send('scene:clip-ended', payload),

  onSettingsChanged: cb => subscribe('settings:changed', cb),
  onRuntimeState: cb => subscribe('pet:runtime-state', cb),
  onReminder: cb => subscribe('pet:reminder', cb),
  onChatState: cb => subscribe('pet:chat-state', cb),
  onExternalState: cb => subscribe('pet:external-state', cb),
  onQuotaLoading: cb => subscribe('pet:quota-loading', cb),
  onQuotaResult: cb => subscribe('pet:quota-result', cb),
  onPlayClip: cb => subscribe('pet:play-clip', cb),
  onFarewell: cb => subscribe('pet:farewell', cb),

  onScenePlay: cb => subscribe('scene:play', cb),
  onSceneSay: cb => subscribe('scene:say', cb),
  onSceneFace: cb => subscribe('scene:face', cb),
  onSceneHold: cb => subscribe('scene:hold', cb),
  onSceneRelease: cb => subscribe('scene:release', cb),
  onSceneWalkExit: cb => subscribe('scene:walk-exit', cb),
})
