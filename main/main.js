'use strict'

const fs = require('fs')
const path = require('path')
const {
  app, BrowserWindow, clipboard, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, net, screen, shell, Tray,
} = require('electron')
const { SettingsStore, CHARACTER_IDS } = require('./settings')
const { StageManager } = require('./stage')
const { SourcesManager } = require('./sources')
const { Director } = require('./director')
const { ForegroundMonitor } = require('./foreground')
const { AutoDndManager } = require('./auto-dnd')
const { AiChatManager, MAX_MESSAGE_LEN } = require('./ai-chat')
const { OcrManager } = require('./ocr')
const { FpsMonitorManager } = require('./fps-monitor')
const { ReminderManager } = require('./reminders')

const PROJECT_ROOT = path.resolve(__dirname, '..')
const PANEL_HTML = path.join(PROJECT_ROOT, 'renderer', 'panel', 'index.html')
const PANEL_PRELOAD = path.join(PROJECT_ROOT, 'preload', 'panel-preload.js')
const TRAY_ICON_PATH = path.join(PROJECT_ROOT, 'assets', 'app', 'tray.png')

const REPO = 'Pasukarunoashi/pet3'
// 面板里能点开的网页都写死在这里，界面只能传名字，不能传任意网址
const LINKS = {
  repo: `https://github.com/${REPO}`,
  releases: `https://github.com/${REPO}/releases/latest`,
  crosspet: 'https://github.com/lokicorvus/crosspet',
  'aboutme-pets': 'https://github.com/hunmer/aboutme-pets',
  'claudia-pet': 'https://github.com/kirito1207/claudia-pet',
  'dsh-pet': 'https://github.com/PC2005-cloud/dsh-pet',
}
// 面板关掉这么久之后释放它占的内存，再打开时重新加载
const PANEL_UNLOAD_MS = 60 * 1000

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
let reminderManager = null
let hideShortcut = { registered: '', error: '' }
let panelUnloadTimer = null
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
    hideShortcutError: hideShortcut.error,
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
  if (reminderManager) reminderManager.stop()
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

// 全局快捷键：把三个人一起藏起来 / 叫出来
function syncHideShortcut({ hideShortcutEnabled, hideShortcut: accelerator }) {
  if (hideShortcut.registered) globalShortcut.unregister(hideShortcut.registered)
  hideShortcut = { registered: '', error: '' }
  if (hideShortcutEnabled) {
    let ok = false
    try {
      ok = globalShortcut.register(accelerator, () => settingsStore.toggleHideAll())
    } catch {
      // 格式无效，按注册失败处理
    }
    hideShortcut = ok ? { registered: accelerator, error: '' } : { registered: '', error: '这个快捷键被别的程序占用了，换一个试试' }
  }
  broadcastExtensionsStatus()
}

// 面板没显示时不推送；重新显示时它会自己拉一份完整的最新状态
function sendToPanel(channel, payload) {
  if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible()) {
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
    width: 920,
    height: 740,
    minWidth: 780,
    minHeight: 540,
    title: '三人桌宠',
    icon: path.join(PROJECT_ROOT, 'assets', 'app', 'icon.png'),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#17151f' : '#f5f4f9',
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
      clearTimeout(panelUnloadTimer)
      panelUnloadTimer = setTimeout(() => {
        if (panelWindow && !panelWindow.isDestroyed() && !panelWindow.isVisible()) panelWindow.destroy()
      }, PANEL_UNLOAD_MS)
    }
  })

  panelWindow.on('show', () => {
    clearTimeout(panelUnloadTimer)
    sendToPanel('panel:refresh', null)
  })

  panelWindow.on('closed', () => {
    clearTimeout(panelUnloadTimer)
    panelWindow = null
  })

  return panelWindow
}

function buildTrayMenu() {
  const { general, characters } = settingsStore.get()
  const template = [
    { label: '打开面板', click: () => createPanelWindow() },
    { type: 'separator' },
    ...CHARACTER_IDS.map(id => ({
      label: characters[id].name,
      type: 'checkbox',
      checked: characters[id].visible,
      click: item => settingsStore.updateCharacter(id, { visible: item.checked }),
    })),
    {
      label: settingsStore.isAnyVisible() ? '全部藏起来' : '叫她们出来',
      accelerator: hideShortcut.registered || undefined,
      registerAccelerator: false,
      click: () => settingsStore.toggleHideAll(),
    },
    { type: 'separator' },
    ...getFocusMenuItems(),
    {
      label: '勿扰模式',
      type: 'checkbox',
      checked: general.dnd,
      click: item => settingsStore.setDnd(item.checked),
    },
  ]
  if (autoDndManager?.isActive()) template.push({ label: '全屏中，已自动隐藏', enabled: false })
  template.push({ type: 'separator' }, { label: '退出', click: () => requestQuitAll() })
  return Menu.buildFromTemplate(template)
}

// 「专注」菜单项，托盘菜单和角色右键菜单共用
function getFocusMenuItems() {
  if (!reminderManager) return []
  const { phase, endsAt } = reminderManager.getStatus()
  if (phase === 'idle') {
    return [{ label: `专注 ${settingsStore.get().reminders.focusMin} 分钟`, click: () => reminderManager.startFocus() }]
  }
  const left = Math.max(1, Math.ceil((endsAt - Date.now()) / 60000))
  return [{ label: `结束${phase === 'focus' ? '专注' : '休息'}（还剩 ${left} 分钟）`, click: () => reminderManager.stopFocus() }]
}

function refreshTrayTooltip() {
  if (!tray || tray.isDestroyed()) return
  let note = ''
  const focus = reminderManager?.getStatus()
  if (autoDndManager?.isActive()) {
    note = '全屏中，已自动隐藏'
  } else if (focus && focus.phase !== 'idle') {
    const end = new Date(focus.endsAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    note = `${focus.phase === 'focus' ? '专注' : '休息'}到 ${end}`
  }
  tray.setToolTip(note ? `三人桌宠 · ${note}` : '三人桌宠')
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
  tray.on('click', () => createPanelWindow())
  // 右键时现做菜单，勾选状态和剩余时间总是最新的
  tray.on('right-click', () => tray.popUpContextMenu(buildTrayMenu()))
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
  settingsStore.flushIfPending()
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

  sourcesManager.on('gemini-work', ({ running }) => {
    stageManager.sendToPet('gemini', 'pet:external-state', { source: 'gemini-work', running })
  })

  // 只有 agy 命令行算「Claude 派活给 Gemini」，才演派活小剧场
  sourcesManager.on('gemini-process', ({ running }) => {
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
        quiet: Boolean(reminderManager && reminderManager.isQuiet()),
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
      reminders: reminderManager.getStatus(),
    }
  })

  ipcMain.handle('panel:focus-start', () => reminderManager.startFocus())
  ipcMain.handle('panel:focus-stop', () => reminderManager.stopFocus())

  ipcMain.handle('panel:open-chat', (_event, id) => {
    if (!stageManager.isValidCharacterId(id)) throw new Error('Invalid character id')
    return aiChatManager.openInputWindow(id)
  })

  ipcMain.handle('panel:open-link', (_event, name) => {
    if (!Object.hasOwn(LINKS, name)) return false
    shell.openExternal(LINKS[name])
    return true
  })

  ipcMain.handle('panel:check-update', () => checkForUpdate())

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
    // 把进程对应到用户认得的东西：哪一位角色、控制面板、画面合成、主程序
    const labelByPid = new Map()
    const { characters } = settingsStore.get()
    for (const id of CHARACTER_IDS) {
      const win = stageManager.getPetWindow(id)
      if (win) labelByPid.set(win.webContents.getOSProcessId(), characters[id].name)
    }
    if (panelWindow && !panelWindow.isDestroyed()) labelByPid.set(panelWindow.webContents.getOSProcessId(), '控制面板')

    const items = new Map()
    for (const m of app.getAppMetrics()) {
      const label = labelByPid.get(m.pid) || { Browser: '主程序', GPU: '画面合成' }[m.type] || '其他'
      const item = items.get(label) || { label, memoryMB: 0, cpuPercent: 0 }
      // 用独占内存：各进程共用的部分不重复计算，和任务管理器里看到的更接近
      item.memoryMB += (m.memory.privateBytes ?? m.memory.workingSetSize) / 1024
      item.cpuPercent += m.cpu.percentCPUUsage
      items.set(label, item)
    }
    const list = [...items.values()].sort((a, b) => b.memoryMB - a.memoryMB)
    return {
      totalMemoryMB: list.reduce((sum, i) => sum + i.memoryMB, 0),
      cpuPercent: list.reduce((sum, i) => sum + i.cpuPercent, 0),
      items: list,
    }
  })
}

// 只在用户点「检查更新」时联网，向 GitHub 问一下最新的发布版本号
async function checkForUpdate() {
  const current = app.getVersion()
  try {
    const res = await net.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const latest = String((await res.json()).tag_name || '').replace(/^v/, '')
    const parts = v => v.split('.').map(n => parseInt(n, 10) || 0)
    const [a, b] = [parts(latest), parts(current)]
    const i = [0, 1, 2].find(k => (a[k] || 0) !== (b[k] || 0))
    return { ok: true, current, latest, newer: i !== undefined && (a[i] || 0) > (b[i] || 0) }
  } catch (err) {
    console.warn('[pet3:main] 检查更新失败:', err.message)
    return { ok: false, current }
  }
}

app.on('second-instance', () => {
  createPanelWindow()
})

if (gotLock) {
  app.whenReady().then(() => {
    const initialSettings = settingsStore.load()
    nativeTheme.themeSource = initialSettings.general.theme

    stageManager = new StageManager(settingsStore, {
      onOpenPanel: () => createPanelWindow(),
      onQuitAll: () => requestQuitAll(),
      onQueryQuota: id => handleQueryQuota(id),
      onOpenChat: id => aiChatManager?.openInputWindow(id),
      onClearChat: id => aiChatManager?.clearHistory(id),
      onStartOcr: id => ocrManager?.startCapture(id),
      getFocusMenuItems,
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
    reminderManager = new ReminderManager(settingsStore, stageManager, director, {
      isDnd: () => settingsStore.get().general.dnd || autoDndManager.isActive(),
      notify: (title, content) => tray?.displayBalloon({ title, content, iconType: 'info' }),
    })
    reminderManager.on('status-changed', () => {
      sendToPanel('reminders:changed', reminderManager.getStatus())
      refreshTrayTooltip()
    })

    director.setChatBusyChecker(id => Boolean(aiChatManager && aiChatManager.isBusy(id)))

    autoDndManager.on('active-changed', active => {
      stageManager.setAutoDnd(active)
      director.setAutoDnd(active)
      refreshTrayTooltip()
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
      reminderManager.onSettingsChanged(next, prev)
      const [now, before] = [next.general, prev.general]
      if (before.autoStart !== now.autoStart) applyLoginItem(now.autoStart)
      if (before.theme !== now.theme) nativeTheme.themeSource = now.theme
      if (before.hideShortcutEnabled !== now.hideShortcutEnabled || before.hideShortcut !== now.hideShortcut) {
        syncHideShortcut(now)
      }
    })
    settingsStore.onPositionSaved((id, x, y) => sendToPanel('pet:position-changed', { id, x, y }))

    // 插拔显示器、改分辨率或缩放：等系统摆好窗口后，把掉到屏幕外的角色接回来
    let displayTimer = null
    const onDisplayChange = () => {
      clearTimeout(displayTimer)
      displayTimer = setTimeout(() => {
        director.cancelActiveScene({ reason: 'display-changed' })
        stageManager.keepPetsOnScreen()
      }, 800)
    }
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(event, onDisplayChange)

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
    reminderManager.start()
    if (initialSettings.general.hideShortcutEnabled) syncHideShortcut(initialSettings.general)

    // 同步当前开机自启设置
    if (initialSettings.general.autoStart) {
      applyLoginItem(true)
    }
  })
}

app.on('before-quit', () => {
  settingsStore.flushIfPending()
  stopAllExtensions()
})

app.on('window-all-closed', () => {
  // 托盘常驻，只有明确退出时才结束进程
  if (isQuitting) {
    app.quit()
  }
})
