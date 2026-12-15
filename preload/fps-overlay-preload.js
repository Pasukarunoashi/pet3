'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('fpsOverlayApi', {
  onUpdate: callback => {
    if (typeof callback !== 'function') return () => {}
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('fps-overlay:update', handler)
    return () => ipcRenderer.removeListener('fps-overlay:update', handler)
  },
})
