'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const EventEmitter = require('events')
const { execFile } = require('child_process')
const { BrowserWindow, clipboard, desktopCapturer, globalShortcut, screen } = require('electron')
const { CHARACTER_IDS } = require('./settings')

const PROJECT_ROOT = path.resolve(__dirname, '..')
const OCR_SCRIPT_PATH = path.join(PROJECT_ROOT, 'tools', 'ocr.ps1')
const OCR_OVERLAY_HTML = path.join(PROJECT_ROOT, 'renderer', 'ocr-overlay', 'index.html')
const OCR_OVERLAY_PRELOAD = path.join(PROJECT_ROOT, 'preload', 'ocr-overlay-preload.js')
const OCR_RESULT_HTML = path.join(PROJECT_ROOT, 'renderer', 'ocr-result', 'index.html')
const OCR_RESULT_PRELOAD = path.join(PROJECT_ROOT, 'preload', 'ocr-result-preload.js')

const OCR_TIMEOUT_MS = 20000
const CAPTURE_WAIT_MS = 180

const SUCCESS_BUBBLES = {
  gemini: '识别好啦，已复制到剪贴板✨',
  claudia: '识别好啦，已经帮你复制到剪贴板啦～',
  fish: '呜噜噜～识别好啦，已复制到剪贴板！',
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

class OcrManager extends EventEmitter {
  constructor(settingsStore, stageManager, callbacks = {}) {
    super()
    this.settingsStore = settingsStore
    this.stageManager = stageManager
    this.callbacks = callbacks

    this.enabled = false
    this.registeredShortcut = ''
    this.shortcutOk = false
    this.shortcutError = ''
    this.busy = false
    this.lastError = ''

    this.overlayWindow = null
    this.captureDisplay = null
    this.resultWindow = null
    this.pendingResultData = null
  }

  startIfEnabled() {
    const ext = this.settingsStore.get()?.extensions || {}
    this._syncState(Boolean(ext.ocr), ext.ocrShortcut || 'Ctrl+Alt+O')
  }

  onSettingsChanged(nextSettings, prevSettings) {
    const prevExt = prevSettings?.extensions || {}
    const nextExt = nextSettings?.extensions || {}

    if (Boolean(prevExt.ocr) !== Boolean(nextExt.ocr) || prevExt.ocrShortcut !== nextExt.ocrShortcut) {
      this._syncState(Boolean(nextExt.ocr), nextExt.ocrShortcut || 'Ctrl+Alt+O')
    }

    // AI 聊天开关变化时同步更新已打开的 OCR 结果窗按钮状态
    if (Boolean(prevExt.aiChat) !== Boolean(nextExt.aiChat) && this.resultWindow && !this.resultWindow.isDestroyed()) {
      if (this.pendingResultData) {
        this.pendingResultData.aiChatEnabled = Boolean(nextExt.aiChat)
        this.resultWindow.webContents.send('ocr-result:data', this.pendingResultData)
      }
    }
  }

  _unregisterShortcut() {
    if (this.registeredShortcut) {
      try {
        globalShortcut.unregister(this.registeredShortcut)
      } catch {
        // 忽略
      }
      this.registeredShortcut = ''
    }
  }

  _syncState(enabled, shortcut) {
    this._unregisterShortcut()
    this.enabled = Boolean(enabled)
    this.shortcutOk = false
    this.shortcutError = ''

    if (!this.enabled) {
      this.closeOverlay()
      this.closeResultWindow()
      this.lastError = ''
      this.emit('status-changed', this.getStatus())
      return
    }

    const accel = typeof shortcut === 'string' && shortcut.trim() ? shortcut.trim() : 'Ctrl+Alt+O'
    try {
      const ok = globalShortcut.register(accel, () => {
        this.startCapture()
      })
      if (ok) {
        this.registeredShortcut = accel
        this.shortcutOk = true
        this.shortcutError = ''
      } else {
        this.shortcutOk = false
        this.shortcutError = '快捷键被占用'
      }
    } catch {
      this.shortcutOk = false
      this.shortcutError = '快捷键格式无效或被占用'
    }

    this.emit('status-changed', this.getStatus())
  }

  stop() {
    this._unregisterShortcut()
    this.closeOverlay()
    this.closeResultWindow()
    this.enabled = false
  }

  getStatus() {
    const ext = this.settingsStore.get()?.extensions || {}
    const scriptExists = fs.existsSync(OCR_SCRIPT_PATH)
    return {
      enabled: this.enabled,
      scriptExists,
      shortcut: ext.ocrShortcut || 'Ctrl+Alt+O',
      shortcutOk: this.shortcutOk,
      shortcutError: this.shortcutError,
      lang: ext.ocrLang || 'zh-Hans-CN',
      busy: this.busy,
      lastError: this.lastError,
    }
  }

  isOverlayWebContents(webContents) {
    return Boolean(this.overlayWindow && !this.overlayWindow.isDestroyed() && this.overlayWindow.webContents === webContents)
  }

  isResultWebContents(webContents) {
    return Boolean(this.resultWindow && !this.resultWindow.isDestroyed() && this.resultWindow.webContents === webContents)
  }

  closeOverlay() {
    if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
      try {
        this.overlayWindow.destroy()
      } catch {
        // 忽略
      }
    }
    this.overlayWindow = null
  }

  closeResultWindow() {
    if (this.resultWindow && !this.resultWindow.isDestroyed()) {
      try {
        this.resultWindow.destroy()
      } catch {
        // 忽略
      }
    }
    this.resultWindow = null
    this.pendingResultData = null
  }

  startCapture(preferredCharId = null) {
    if (!this.enabled) {
      return { ok: false, reason: '文字识别未开启' }
    }
    if (this.busy) {
      return { ok: false, reason: '正在识别中，请稍候' }
    }
    if (!fs.existsSync(OCR_SCRIPT_PATH)) {
      this.lastError = '未找到 tools/ocr.ps1'
      this.emit('status-changed', this.getStatus())
      return { ok: false, reason: this.lastError }
    }

    if (preferredCharId && CHARACTER_IDS.includes(preferredCharId)) {
      this.callbacks.onCharUsed?.(preferredCharId)
    }

    this.closeOverlay()

    const cursor = screen.getCursorScreenPoint()
    const display = screen.getDisplayNearestPoint(cursor) || screen.getPrimaryDisplay()
    this.captureDisplay = display
    const b = display.bounds

    const win = new BrowserWindow({
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height,
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      hasShadow: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: OCR_OVERLAY_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', e => e.preventDefault())

    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return
      win.setAlwaysOnTop(true, 'screen-saver')
      win.setBounds(b)
      win.show()
      win.focus()
    })

    win.on('closed', () => {
      if (this.overlayWindow === win) {
        this.overlayWindow = null
      }
    })

    this.overlayWindow = win
    win.loadFile(OCR_OVERLAY_HTML)
    return { ok: true }
  }

  cancelCapture() {
    this.closeOverlay()
    this.captureDisplay = null
  }

  async submitSelection(rect) {
    const display = this.captureDisplay || screen.getPrimaryDisplay()
    this.closeOverlay()
    this.captureDisplay = null

    if (!this.enabled || !rect || typeof rect !== 'object') return
    const rx = Math.round(Number(rect.x))
    const ry = Math.round(Number(rect.y))
    const rw = Math.round(Number(rect.width))
    const rh = Math.round(Number(rect.height))
    if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rw) || !Number.isFinite(rh)) return
    if (rw < 8 || rh < 8) return

    if (this.busy) return
    this.busy = true
    this.lastError = ''
    this.emit('status-changed', this.getStatus())

    // 若选区覆盖到桌宠窗口，临时隐藏它们并在截图后立即恢复
    const selGlobal = {
      x: display.bounds.x + rx,
      y: display.bounds.y + ry,
      width: rw,
      height: rh,
    }
    const hiddenPets = []
    for (const id of CHARACTER_IDS) {
      const pWin = this.stageManager.getPetWindow(id)
      if (!pWin || !pWin.isVisible()) continue
      const pb = pWin.getBounds()
      const overlaps =
        selGlobal.x < pb.x + pb.width &&
        selGlobal.x + selGlobal.width > pb.x &&
        selGlobal.y < pb.y + pb.height &&
        selGlobal.y + selGlobal.height > pb.y
      if (overlaps) {
        pWin.hide()
        hiddenPets.push(pWin)
      }
    }

    const restorePets = () => {
      for (const pWin of hiddenPets) {
        if (!pWin.isDestroyed()) {
          pWin.showInactive()
        }
      }
      hiddenPets.length = 0
    }

    let tmpPngPath = ''
    try {
      // 遮罩关闭后等 ~180ms 再截屏，避免把半透明遮罩截进图里
      await sleep(CAPTURE_WAIT_MS)

      const physW = Math.max(1, Math.round(display.size.width * (display.scaleFactor || 1)))
      const physH = Math.max(1, Math.round(display.size.height * (display.scaleFactor || 1)))
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: physW, height: physH },
      })

      restorePets()

      if (!sources || !sources.length) {
        throw new Error('无法获取屏幕截图')
      }

      const allDisplays = screen.getAllDisplays()
      const dispIdx = allDisplays.findIndex(d => d.id === display.id)
      const source =
        sources.find(s => String(s.display_id) === String(display.id)) ||
        (dispIdx >= 0 && sources[dispIdx]) ||
        sources[0]

      const thumb = source.thumbnail
      const imgSize = thumb.getSize()
      if (!imgSize.width || !imgSize.height) {
        throw new Error('屏幕截图为空')
      }

      const sx = imgSize.width / Math.max(1, display.bounds.width)
      const sy = imgSize.height / Math.max(1, display.bounds.height)

      const cropX = Math.max(0, Math.min(imgSize.width - 1, Math.round(rx * sx)))
      const cropY = Math.max(0, Math.min(imgSize.height - 1, Math.round(ry * sy)))
      const cropW = Math.max(1, Math.min(imgSize.width - cropX, Math.round(rw * sx)))
      const cropH = Math.max(1, Math.min(imgSize.height - cropY, Math.round(rh * sy)))

      const cropped = thumb.crop({ x: cropX, y: cropY, width: cropW, height: cropH })
      const pngBuffer = cropped.toPNG()

      tmpPngPath = path.join(os.tmpdir(), `pet3-ocr-${Date.now()}.png`)
      fs.writeFileSync(tmpPngPath, pngBuffer)

      const lang = this.settingsStore.get()?.extensions?.ocrLang || 'zh-Hans-CN'
      const result = await this._runOcrScript(tmpPngPath, lang)
      this._handleOcrOutcome(result)
    } catch (err) {
      restorePets()
      const msg = err?.message || '文字识别过程出错'
      this.lastError = msg
      this._handleOcrOutcome({ ok: false, error: msg })
    } finally {
      restorePets()
      if (tmpPngPath) {
        try {
          if (fs.existsSync(tmpPngPath)) fs.unlinkSync(tmpPngPath)
        } catch {
          // 忽略临时文件清理失败
        }
      }
      this.busy = false
      this.emit('status-changed', this.getStatus())
    }
  }

  _runOcrScript(pngPath, lang) {
    return new Promise(resolve => {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          OCR_SCRIPT_PATH,
          '-Path',
          pngPath,
          '-Lang',
          lang,
        ],
        {
          encoding: 'utf8',
          timeout: OCR_TIMEOUT_MS,
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          const out = String(stdout || '').trim()
          if (out) {
            try {
              const parsed = JSON.parse(out)
              if (parsed && typeof parsed === 'object') {
                return resolve(parsed)
              }
            } catch {
              // 继续走错误兜底
            }
          }
          if (error) {
            const msg = error.killed
              ? '文字识别超时（20秒）'
              : (String(stderr || '').trim().split(/\r?\n/)[0] || error.message || '调用文字识别脚本失败')
            return resolve({ ok: false, error: msg })
          }
          resolve({ ok: false, error: '未收到有效的文字识别结果' })
        }
      )
    })
  }

  _pickHelperChar() {
    const recent = this.callbacks.getRecentCharId?.()
    if (recent && CHARACTER_IDS.includes(recent) && this.stageManager.isPetVisible(recent)) {
      return recent
    }
    if (this.stageManager.isPetVisible('gemini')) return 'gemini'
    for (const id of CHARACTER_IDS) {
      if (this.stageManager.isPetVisible(id)) return id
    }
    return recent && CHARACTER_IDS.includes(recent) ? recent : 'gemini'
  }

  _handleOcrOutcome(result) {
    const settings = this.settingsStore.get()
    const helperId = this._pickHelperChar()
    const charName = settings.characters?.[helperId]?.name || helperId
    const charData = this.stageManager.getCharacterData(helperId)
    const accent = charData?.config?.accent || '#9B72CB'
    const aiChatEnabled = Boolean(settings.extensions?.aiChat)

    if (!result || !result.ok) {
      const errMsg = result?.error || '文字识别失败，请稍后重试'
      this.lastError = errMsg
      if (this.stageManager.isPetVisible(helperId)) {
        this.stageManager.sendToPet(helperId, 'scene:say', {
          line: errMsg,
          bubbleMs: 5200,
        })
      }
      this._openResultWindow({
        ok: false,
        text: '',
        notice: errMsg,
        charId: helperId,
        charName,
        accent,
        aiChatEnabled,
      })
      return
    }

    const text = String(result.text || '').trim()
    if (!text) {
      const emptyMsg = '没有识别到文字呢，试试框选清晰一点的区域吧～'
      if (this.stageManager.isPetVisible(helperId)) {
        this.stageManager.sendToPet(helperId, 'scene:say', {
          line: emptyMsg,
          bubbleMs: 4800,
        })
      }
      this._openResultWindow({
        ok: false,
        text: '',
        notice: emptyMsg,
        charId: helperId,
        charName,
        accent,
        aiChatEnabled,
      })
      return
    }

    this.lastError = ''
    try {
      clipboard.writeText(text)
    } catch {
      // 忽略剪贴板异常
    }

    if (this.stageManager.isPetVisible(helperId)) {
      this.stageManager.sendToPet(helperId, 'scene:say', {
        line: SUCCESS_BUBBLES[helperId] || SUCCESS_BUBBLES.gemini,
        bubbleMs: 4600,
      })
    }

    this._openResultWindow({
      ok: true,
      text,
      notice: '已自动复制到剪贴板，可直接编辑后复制或让角色解释/翻译',
      charId: helperId,
      charName,
      accent,
      aiChatEnabled,
    })
  }

  _openResultWindow(data) {
    this.pendingResultData = data

    if (this.resultWindow && !this.resultWindow.isDestroyed()) {
      this.resultWindow.webContents.send('ocr-result:data', data)
      this.resultWindow.show()
      this.resultWindow.focus()
      return
    }

    const cursor = screen.getCursorScreenPoint()
    const display = screen.getDisplayNearestPoint(cursor) || screen.getPrimaryDisplay()
    const wa = display.workArea
    const winW = 400
    const winH = 290
    const x = Math.max(wa.x + 12, Math.min(wa.x + wa.width - winW - 12, Math.round(cursor.x - winW / 2)))
    const y = Math.max(wa.y + 12, Math.min(wa.y + wa.height - winH - 12, Math.round(cursor.y - winH / 2)))

    const win = new BrowserWindow({
      x,
      y,
      width: winW,
      height: winH,
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      hasShadow: true,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: OCR_RESULT_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', e => e.preventDefault())

    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return
      win.show()
      win.focus()
    })

    win.webContents.once('did-finish-load', () => {
      if (!win.isDestroyed() && this.pendingResultData) {
        win.webContents.send('ocr-result:data', this.pendingResultData)
      }
    })

    win.on('closed', () => {
      if (this.resultWindow === win) {
        this.resultWindow = null
        this.pendingResultData = null
      }
    })

    this.resultWindow = win
    win.loadFile(OCR_RESULT_HTML)
  }
}

module.exports = {
  OCR_SCRIPT_PATH,
  OcrManager,
}
