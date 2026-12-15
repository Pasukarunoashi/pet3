'use strict'

const { contextBridge, ipcRenderer } = require('electron')

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {}
  const handler = (_event, payload) => callback(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('ocrResultApi', {
  copy: text => ipcRenderer.invoke('ocr-result:copy', text),
  askAi: (charId, text) => ipcRenderer.invoke('ocr-result:ask-ai', charId, text),
  close: () => ipcRenderer.send('ocr-result:close'),
  onData: cb => subscribe('ocr-result:data', cb),
})
