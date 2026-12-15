'use strict'

const fs = require('fs')
const path = require('path')
const { app, BrowserWindow, clipboard, ipcMain, Menu, Tray, nativeImage } = require('electron')
const { SettingsStore, CHARACTER_IDS } = require('./settings')
const { StageManager } = require('./stage')
const { SourcesManager } = require('./sources')
const { Director } = require('./director')
const { ForegroundMonitor } = require('./foreground')
const { AutoDndManager } = require('./auto-dnd')
const { AiChatManager, MAX_MESSAGE_LEN } = require('./ai-chat')
const { OcrManager } = require('./ocr')
const { FpsMonitorManager } = require('./fps-monitor')

const PROJECT_ROOT = path.resolve(__dirname, '..')
const PANEL_HTML = path.join(PROJECT_ROOT, 'renderer', 'panel', 'index.html')
const PANEL_PRELOAD = path.join(PROJECT_ROOT, 'preload', 'panel-preload.js')
const TRAY_ICON_PATH = path.join(PROJECT_ROOT, 'assets', 'app', 'tray.png')

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
}

const settingsStore = new SettingsStore()
const sourcesManager = new SourcesManager(settingsStore)
const foregroundMonitor = new ForegroundMonitor()
let stageManager = null
let director = null
let autoDndManager = null
let aiChatManager = null
let ocrManager = null
let fpsMonitorManager = null
let lastInteractedCharId = 'gemini'
let panelWindow = null
let tray = null
let isQuitting = false

function recordRecentChar(id) {
  if (CHARACTER_IDS.includes(id)) {
    lastInteractedCharId = id
  }
}

function getExtensionsSnapshot() {
  return {
    aiChat: aiChatManager ? aiChatManager.getStatus() : null,
    ocr: ocrManager ? ocrManager.getStatus() : null,
    fpsMonitor: fpsMonitorManager ? fpsMonitorManager.getStatus() : null,
    autoDnd: autoDndManager ? autoDndManager.getStatus() : null,
  }
}

function broadcastExtensionsStatus() {
  sendToPanel('extensions:status-changed', getExtensionsSnapshot())
}

function stopAllExtensions() {
  if (aiChatManager) aiChatManager.stop()
  if (ocrManager) ocrManager.stop()
  if (fpsMonitorManager) fpsMonitorManager.stop()
  if (autoDndManager) autoDndManager.stop()
  foregroundMonitor.stopAll()
}

function applyLoginItem(autoStart) {
  try {
    // 未打包时 execPath 是 node_modules 里的 electron.exe，必须带上应用目录作参数，
    // 否则开机只会打开 Electron 的默认欢迎窗口。顺便清掉旧版写入的无参数条目。
    app.setLoginItemSettings({ openAtLogin: false })
    const opts = { openAtLogin: Boolean(autoStart), name: 'pet3' }
    if (!app.isPackaged) {
      opts.path = process.execPath
      opts.args = [app.getAppPath()]
    }
    app.setLoginItemSettings(opts)
  } catch (err) {
    console.error('[pet3:main] 设置开机自启失败:', err.message)
  }
}

function sendToPanel(channel, payload) {
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.webContents.send(channel, payload)
  }
}

function createPanelWindow() {
  if (panelWindow && !panelWindow.isDestroyed()) {
    if (panelWindow.isMinimized()) panelWindow.restore()
    panelWindow.show()
    panelWindow.focus()
    return panelWindow
  }

  panelWindow = new BrowserWindow({
    width: 860,
    height: 600,
    minWidth: 760,
    minHeight: 520,
    title: '三人桌宠',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: PANEL_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  panelWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  panelWindow.webContents.on('will-navigate', e => e.preventDefault())

  panelWindow.loadFile(PANEL_HTML)

  panelWindow.once('ready-to-show', () => {
    if (panelWindow && !panelWindow.isDestroyed()) {
      panelWindow.show()
    }
  })

  panelWindow.on('close', event => {
    if (!isQuitting) {
      event.preventDefault()
      panelWindow.hide()
    }
  })

  panelWindow.on('closed', () => {
    panelWindow = null
  })

  return panelWindow
}

function buildTrayMenu() {
  const settings = settingsStore.get()
  const autoDndActive = Boolean(autoDndManager && autoDndManager.isActive())
  const template = [
    {
      label: '打开面板',
      click: () => createPanelWindow(),
    },
    { type: 'separator' },
    {
      label: '全部显示',
      click: () => settingsStore.setAllVisible(true),
    },
    {
      label: '全部隐藏',
      click: () => settingsStore.setAllVisible(false),
    },
    {
      label: '勿扰模式',
      type: 'checkbox',
      checked: Boolean(settings.general.dnd),
      click: item => settingsStore.setDnd(Boolean(item.checked)),
    },
  ]
  if (autoDndActive) {
    template.push({
      label: '全屏中，已自动隐藏',
      enabled: false,
    })
  }
  template.push(
    { type: 'separator' },
    {
      label: '退出',
      click: () => requestQuitAll(),
    }
  )
  return Menu.buildFromTemplate(template)
}

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed()) return
  const autoDndActive = Boolean(autoDndManager && autoDndManager.isActive())
  tray.setToolTip(autoDndActive ? '三人桌宠 · 全屏中，已自动隐藏' : '三人桌宠')
  tray.setContextMenu(buildTrayMenu())
}

function createTray() {
  let icon = nativeImage.createEmpty()
  try {
    if (fs.existsSync(TRAY_ICON_PATH)) {
      const loaded = nativeImage.createFromPath(TRAY_ICON_PATH)
      if (!loaded.isEmpty()) {
        icon = loaded.resize({ width: 16, height: 16 })
      }
    }
  } catch (err) {
    console.error('[pet3:main] 读取托盘图标失败:', err.message)
  }

  tray = new Tray(icon)
  tray.setToolTip('三人桌宠')
  tray.setContextMenu(buildTrayMenu())
  tray.on('click', () => {
    createPanelWindow()
  })
}

function handleQueryQuota(id) {
  if (id === 'claudia') {
    sourcesManager.queryClaudiaQuota()
    return true
  }
  if (id === 'gemini') {
    sourcesManager.queryAgyUsage(true)
    return true
  }
  if (id === 'fish') {
    sourcesManager.queryFishBalance(true)
    return true
  }
  return false
}

function requestQuitAll() {
  if (isQuitting) {
    app.quit()
    return
  }
  isQuitting = true
  stopAllExtensions()
  if (director) director.stop()
  sourcesManager.stop()
  if (stageManager) {
    stageManager.broadcastToPets('pet:farewell', {})
  }
  setTimeout(() => {
    if (stageManager) stageManager.destroyAll()
    if (panelWindow && !panelWindow.isDestroyed()) {
      panelWindow.destroy()
    }
    if (tray && !tray.isDestroyed()) {
      tray.destroy()
    }
    app.quit()
  }, 650)
}

function wireSources() {
  sourcesManager.on('sources-changed', snapshot => {
    sendToPanel('sources:changed', snapshot)
    broadcastExtensionsStatus()
  })

  sourcesManager.on('claudia-state', state => {
    stageManager.sendToPet('claudia', 'pet:external-state', {
      source: 'claude-code',
      ...state,
    })
  })

  sourcesManager.on('claudia-quota', quota => {
    const lefts = (quota?.bars || [])
      .map(b => b.left)
      .filter(v => typeof v === 'number' && Number.isFinite(v))
    const minLeft = lefts.length ? Math.min(...lefts) : null
    if (minLeft !== null && minLeft < 0.2) {
      director?.handleQuotaUpdate('claudia', { isLow: true })
    }
  })

  sourcesManager.on('claudia-quota-result', result => {
    stageManager.sendToPet('claudia', 'pet:quota-result', result)
  })

  sourcesManager.on('gemini-usage-loading', () => {
    stageManager.sendToPet('gemini', 'pet:quota-loading', {})
  })

  sourcesManager.on('gemini-usage-result', result => {
    stageManager.sendToPet('gemini', 'pet:quota-result', result)
    if (result?.ok && Number.isFinite(result.minLeft) && result.minLeft < 20) {
      director?.handleQuotaUpdate('gemini', { isLow: true })
    }
  })

  sourcesManager.on('gemini-process', payload => {
    const running = Boolean(payload?.running)
    stageManager.sendToPet('gemini', 'pet:external-state', {
      source: 'agy-process',
      running,
    })
    director?.handleGeminiProcess(running)
  })

  sourcesManager.on('fish-state', state => {
    stageManager.sendToPet('fish', 'pet:external-state', {
      source: 'dsh',
      ...state,
    })
  })

  sourcesManager.on('fish-balance-loading', () => {
    stageManager.sendToPet('fish', 'pet:quota-loading', {})
  })

  sourcesManager.on('fish-balance-result', result => {
    stageManager.sendToPet('fish', 'pet:quota-result', result)
    if (result?.ok && ((Number.isFinite(result.total) && result.total < 3) || result.low)) {
      director?.handleQuotaUpdate('fish', { isLow: true })
    }
  })
}

function registerIpc() {
  // ---- 角色窗口 IPC ----
  ipcMain.handle('pet:get-init', (event, requestedId) => {
    const boundId = stageManager.getIdForWebContents(event.sender)
    const id = boundId || (stageManager.isValidCharacterId(requestedId) ? requestedId : null)
    if (!id) throw new Error('Invalid character id')

    const data = stageManager.getCharacterData(id)
    return {
      id,
      character: data.config,
      settings: settingsStore.get(),
      sources: sourcesManager.getSnapshot(),
      runtime: {
        autoDnd: Boolean(autoDndManager && autoDndManager.isActive()),
      },
    }
  })

  ipcMain.on('pet:set-ignore-mouse', (event, ignore) => {
    const id = stageManager.getIdForWebContents(event.sender)
    if (!id) return
    stageManager.setIgnoreMouse(id, Boolean(ignore))
  })

  ipcMain.on('pet:drag-start', event => {
    const id = stageManager.getIdForWebContents(event.sender)
    if (!id) return
    stageManager.startDrag(id)
  })

  ipcMain.on('pet:drag-move', event => {
    const id = stageManager.getIdForWebContents(event.sender)
    if (!id) return
    stageManager.moveDrag(id)
  })

  ipcMain.on('pet:drag-end', event => {
    const id = stageManager.getIdForWebContents(event.sender)
    if (!id) return
    stageManager.endDrag(id)
  })

  ipcMain.on('pet:context-menu', event => {
    const id = stageManager.getIdForWebContents(event.sender)
    if (!id) return
    recordRecentChar(id)
    stageManager.showContextMenu(id)
  })

  ipcMain.on('pet:open-chat', event => {
    const id = stageManager.getIdForWebContents(event.sender)
    if (!id) return
    recordRecentChar(id)
    aiChatManager?.openInputWindow(id)
  })

  ipcMain.on('pet:report-status', (event, status) => {
    const id = stageManager.getIdForWebContents(event.sender)
    if (!id) return
    stageManager.updatePetStatus(id, status)
  })

  ipcMain.on('pet:event', (event, payload) => {
    const id = stageManager.getIdForWebContents(event.sender)
    if (!id || !payload || typeof payload !== 'object') return
    if (!['click', 'drag', 'pout', 'sleep'].includes(payload.type)) return
    if (payload.type === 'click' || payload.type === 'drag') {
      recordRecentChar(id)
    }
    director?.handlePetEvent(id, { type: payload.type })
  })

  ipcMain.on('scene:clip-ended', (event, payload) => {
    const id = stageManager.getIdForWebContents(event.sender)
    if (!id || !payload || typeof payload !== 'object') return
    if (typeof payload.token !== 'string' || payload.token.length > 64) return
    director?.handleClipEnded(id, { token: payload.token })
  })

  // ---- 扩展功能浮窗 IPC（严格校验 sender 与参数） ----
  ipcMain.handle('chat-input:send', (event, text) => {
    if (!aiChatManager || !aiChatManager.isInputWebContents(event.sender)) {
      return { ok: false, error: '非法请求来源' }
    }
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_MESSAGE_LEN) {
      return { ok: false, error: `消息长度需在 1 ~ ${MAX_MESSAGE_LEN} 字以内` }
    }
    const charId = aiChatManager.getActiveInputCharId()
    if (!charId) return { ok: false, error: '未指定聊天角色' }
    // 后台发起回复，不阻塞输入窗立即关闭
    aiChatManager.sendMessage(charId, text)
    return { ok: true }
  })

  ipcMain.on('chat-input:close', event => {
    if (!aiChatManager || !aiChatManager.isInputWebContents(event.sender)) return
    aiChatManager.closeInputWindow()
  })

  ipcMain.on('ocr-overlay:submit', (event, rect) => {
    if (!ocrManager || !ocrManager.isOverlayWebContents(event.sender)) return
    ocrManager.submitSelection(rect)
  })

  ipcMain.on('ocr-overlay:cancel', event => {
    if (!ocrManager || !ocrManager.isOverlayWebContents(event.sender)) return
    ocrManager.cancelCapture()
  })

  ipcMain.handle('ocr-result:copy', (event, text) => {
    if (!ocrManager || !ocrManager.isResultWebContents(event.sender)) {
      return { ok: false }
    }
    if (typeof text !== 'string') return { ok: false }
    clipboard.writeText(text.slice(0, 50000))
    return { ok: true }
  })

  ipcMain.handle('ocr-result:ask-ai', (event, charId, text) => {
    if (!ocrManager || !ocrManager.isResultWebContents(event.sender)) {
      return { ok: false, error: '非法请求来源' }
    }
    if (!stageManager.isValidCharacterId(charId)) {
      return { ok: false, error: '无效的角色 ID' }
    }
    if (!aiChatManager || !settingsStore.get()?.extensions?.aiChat) {
      return { ok: false, error: 'AI 聊天未开启' }
    }
    if (typeof text !== 'string' || !text.trim()) {
      return { ok: false, error: '没有可发送的文字' }
    }
    const prompt = `请帮我简要解释或翻译下面这段文字：\n${text.trim()}`.slice(0, MAX_MESSAGE_LEN)
    if (aiChatManager.isBusy(charId)) {
      return { ok: false, error: '该角色正在回复上一条消息，请稍候' }
    }
    aiChatManager.sendMessage(charId, prompt)
    return { ok: true }
  })

  ipcMain.on('ocr-result:close', event => {
    if (!ocrManager || !ocrManager.isResultWebContents(event.sender)) return
    ocrManager.closeResultWindow()
  })

  // ---- 控制面板 IPC ----
  ipcMain.handle('panel:get-snapshot', () => {
    return {
      version: app.getVersion(),
      settings: settingsStore.get(),
      sources: sourcesManager.getSnapshot(),
      characters: stageManager.getCatalogSummary(),
      statuses: stageManager.getPetStatuses(),
      scenes: director ? director.getSceneCatalog() : [],
      sceneHistory: director ? director.getHistory() : [],
      extensions: getExtensionsSnapshot(),
    }
  })

  ipcMain.handle('panel:update-settings', (_event, patch) => {
    if (!patch || typeof patch !== 'object') return settingsStore.get()
    return settingsStore.update(patch)
  })

  ipcMain.handle('panel:update-character', (_event, id, patch) => {
    if (!stageManager.isValidCharacterId(id)) {
      throw new Error('Invalid character id')
    }
    if (!patch || typeof patch !== 'object') return settingsStore.get()
    return settingsStore.updateCharacter(id, patch)
  })

  ipcMain.handle('panel:reset-position', (_event, id) => {
    if (!stageManager.isValidCharacterId(id)) {
      throw new Error('Invalid character id')
    }
    stageManager.resetPosition(id)
    return settingsStore.get()
  })

  ipcMain.handle('panel:toggle-hide-all', () => {
    return settingsStore.toggleHideAll()
  })

  ipcMain.handle('panel:toggle-mute-all', () => {
    return settingsStore.toggleMuteAll()
  })

  ipcMain.handle('panel:toggle-dnd', () => {
    return settingsStore.toggleDnd()
  })

  ipcMain.handle('panel:play-clip', (_event, id, clip) => {
    if (!stageManager.isValidCharacterId(id)) {
      throw new Error('Invalid character id')
    }
    if (!stageManager.isValidClip(id, clip)) {
      throw new Error('Invalid clip name')
    }
    return stageManager.playClipOnPet(id, clip)
  })

  ipcMain.handle('panel:query-quota', (_event, id) => {
    if (!stageManager.isValidCharacterId(id)) {
      throw new Error('Invalid character id')
    }
    return handleQueryQuota(id)
  })

  ipcMain.handle('panel:check-connections', () => {
    return sourcesManager.checkConnections()
  })

  ipcMain.handle('panel:deepseek-set-key', (_event, apiKey) => {
    if (typeof apiKey !== 'string') {
      return { ok: false, error: '无效的 API Key 参数' }
    }
    return sourcesManager.saveFishApiKey(apiKey)
  })

  ipcMain.handle('panel:deepseek-clear-key', () => {
    return sourcesManager.clearFishApiKey()
  })

  ipcMain.handle('panel:run-scene', (_event, sceneId) => {
    if (!director || !director.isValidSceneId(sceneId)) {
      return { ok: false, reason: '无效的剧情 ID' }
    }
    return director.runSceneManual(sceneId)
  })

  ipcMain.handle('panel:chat-clear', (_event, charId) => {
    if (charId !== null && charId !== undefined && !stageManager.isValidCharacterId(charId)) {
      throw new Error('Invalid character id')
    }
    return aiChatManager ? aiChatManager.clearHistory(charId || null) : { ok: false }
  })

  ipcMain.handle('panel:ocr-start', () => {
    return ocrManager ? ocrManager.startCapture() : { ok: false, reason: '文字识别模块未就绪' }
  })

  ipcMain.handle('panel:fps-recheck', () => {
    if (fpsMonitorManager) fpsMonitorManager.recheckPermission()
    return getExtensionsSnapshot()
  })

  ipcMain.handle('panel:extensions-recheck', () => {
    if (fpsMonitorManager) fpsMonitorManager.recheckPermission()
    const snap = getExtensionsSnapshot()
    broadcastExtensionsStatus()
    return snap
  })

  ipcMain.handle('panel:copy-text', (_event, text) => {
    if (typeof text !== 'string' || text.length > 2000) {
      return { ok: false }
    }
    clipboard.writeText(text)
    return { ok: true }
  })

  ipcMain.handle('panel:get-app-metrics', () => {
    const metrics = app.getAppMetrics()
    let totalWorkingSetKB = 0
    const processes = metrics.map(m => {
      const wsKB = Number(m.memory?.workingSetSize) || 0
      totalWorkingSetKB += wsKB
      return {
        pid: m.pid,
        type: m.type || 'Unknown',
        name: m.name || m.serviceName || '',
        memoryMB: Math.round((wsKB / 1024) * 10) / 10,
        cpuPercent: Math.round((Number(m.cpu?.percentCPUUsage) || 0) * 10) / 10,
      }
    })
    return {
      totalMemoryMB: Math.round((totalWorkingSetKB / 1024) * 10) / 10,
      processCount: processes.length,
      processes,
    }
  })
}

app.on('second-instance', () => {
  createPanelWindow()
})

if (gotLock) {
  app.whenReady().then(() => {
    const initialSettings = settingsStore.load()

    stageManager = new StageManager(settingsStore, {
      onOpenPanel: () => createPanelWindow(),
      onQuitAll: () => requestQuitAll(),
      onQueryQuota: id => handleQueryQuota(id),
      onOpenChat: id => aiChatManager?.openInputWindow(id),
      onClearChat: id => aiChatManager?.clearHistory(id),
      onStartOcr: id => ocrManager?.startCapture(id),
      onPetStatusChanged: (id, status) => {
        sendToPanel('pet:status-changed', { id, status })
      },
      onPetUserInteract: (id, kind) => {
        recordRecentChar(id)
        director?.handlePetEvent(id, { type: kind })
      },
    })

    stageManager.loadCharacters()

    director = new Director(settingsStore, stageManager, sourcesManager)
    director.on('history-changed', history => {
      sendToPanel('director:history-changed', history)
    })

    autoDndManager = new AutoDndManager(settingsStore, foregroundMonitor)
    aiChatManager = new AiChatManager(settingsStore, stageManager, sourcesManager, {
      onCharUsed: id => recordRecentChar(id),
      onChatStart: id => {
        // 开始聊天时若角色正在演互动剧情，打断剧情把舞台让给聊天
        director?.handlePetEvent(id, { type: 'click' })
      },
    })
    ocrManager = new OcrManager(settingsStore, stageManager, {
      onCharUsed: id => recordRecentChar(id),
      getRecentCharId: () => lastInteractedCharId,
    })
    fpsMonitorManager = new FpsMonitorManager(settingsStore, foregroundMonitor)

    director.setChatBusyChecker(id => Boolean(aiChatManager && aiChatManager.isBusy(id)))

    autoDndManager.on('active-changed', active => {
      stageManager.setAutoDnd(active)
      director.setAutoDnd(active)
      refreshTrayMenu()
      broadcastExtensionsStatus()
    })
    autoDndManager.on('status-changed', () => broadcastExtensionsStatus())
    aiChatManager.on('status-changed', () => broadcastExtensionsStatus())
    ocrManager.on('status-changed', () => broadcastExtensionsStatus())
    fpsMonitorManager.on('status-changed', () => broadcastExtensionsStatus())

    settingsStore.onChange((next, prev) => {
      stageManager.applySettings(next, prev)
      sourcesManager.onSettingsChanged(next, prev)
      director.onSettingsChanged(next, prev)
      aiChatManager.onSettingsChanged(next, prev)
      ocrManager.onSettingsChanged(next, prev)
      fpsMonitorManager.onSettingsChanged(next, prev)
      autoDndManager.onSettingsChanged(next, prev)
      refreshTrayMenu()
      if (prev.general.autoStart !== next.general.autoStart) {
        applyLoginItem(next.general.autoStart)
      }
    })

    registerIpc()
    wireSources()
    createTray()
    stageManager.createAllWindows()
    sourcesManager.start()
    director.start()

    // 所有扩展功能默认关闭，仅当用户已开启对应开关时才启动
    aiChatManager.startIfEnabled()
    ocrManager.startIfEnabled()
    fpsMonitorManager.startIfEnabled()
    autoDndManager.startIfEnabled()

    // 同步当前开机自启设置
    if (initialSettings.general.autoStart) {
      applyLoginItem(true)
    }
  })
}

app.on('before-quit', () => {
  stopAllExtensions()
})

app.on('window-all-closed', () => {
  // 托盘常驻，只有明确退出时才结束进程
  if (isQuitting) {
    app.quit()
  }
})
