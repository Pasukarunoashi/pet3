'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('ocrOverlayApi', {
  submit: rect => ipcRenderer.send('ocr-overlay:submit', rect),
  cancel: () => ipcRenderer.send('ocr-overlay:cancel'),
})
