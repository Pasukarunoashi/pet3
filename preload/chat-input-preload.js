'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('chatInputApi', {
  send: text => ipcRenderer.invoke('chat-input:send', text),
  close: () => ipcRenderer.send('chat-input:close'),
})
