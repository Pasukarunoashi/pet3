'use strict'

const fs = require('fs')
const path = require('path')
const EventEmitter = require('events')
const { execFile, spawn } = require('child_process')
const { BrowserWindow, screen } = require('electron')

const PROJECT_ROOT = path.resolve(__dirname, '..')
const PRESENTMON_EXE = path.join(PROJECT_ROOT, 'vendor', 'presentmon', 'PresentMon-2.6.0-x64.exe')
const FPS_OVERLAY_HTML = path.join(PROJECT_ROOT, 'renderer', 'fps-overlay', 'index.html')
const FPS_OVERLAY_PRELOAD = path.join(PROJECT_ROOT, 'preload', 'fps-overlay-preload.js')

const CONSUMER_ID = 'fps-monitor'
const PERMISSION_CMD = 'Add-LocalGroupMember -SID S-1-5-32-559 -Member ([Security.Principal.WindowsIdentity]::GetCurrent()).User.Value'
const OVERLAY_W = 164
const OVERLAY_H = 34
const OVERLAY_MARGIN = 12
const WINDOW_MS = 1000
const OVERLAY_UPDATE_INTERVAL_MS = 400
const PANEL_NOTIFY_INTERVAL_MS = 1000

const PERMISSION_ERROR_RE = /access\s+denied|administrator|privilege|elevation|0x80070005|performance\s+log/i

function findFrameTimeColumn(headers) {
  const clean = headers.map(h => String(h || '').trim().replace(/^"|"$/g, ''))
  let idx = clean.indexOf('MsBetweenPresents')
  if (idx >= 0) return idx
  idx = clean.findIndex(h => h.toLowerCase() === 'msbetweenpresents')
  if (idx >= 0) return idx
  idx = clean.findIndex(h => h.toLowerCase() === 'frametime')
  if (idx >= 0) return idx
  return clean.findIndex(h => h.toLowerCase().includes('msbetweenpresents'))
}

class FpsMonitorManager extends EventEmitter {
  constructor(settingsStore, foregroundMonitor) {
    super()
    this.settingsStore = settingsStore
    this.foregroundMonitor = foregroundMonitor

    this.enabled = false
    this.state = 'disabled' // 'disabled' | 'unavailable' | 'missingExe' | 'waiting' | 'monitoring' | 'needPermission'
    this.error = ''

    this.currentPid = null
    this.currentProcessName = ''
    this.currentDisplay = null
    this.currentFps = null
    this.currentLow1 = null

    this.child = null
    this._killingChild = null
    this.stdoutRemainder = ''
    this.frameTimeCol = -1
    this.receivedData = false
    this.samples = []
    this.lastOverlayPushMs = 0
    this.lastPanelNotifyMs = 0
    this.lastOverlayPayload = null

    this.overlayWindow = null

    this._onSample = sample => this._handleSample(sample)
    this._onUnavailable = payload => this._handleUnavailable(payload)
  }

  startIfEnabled() {
    const enabled = Boolean(this.settingsStore.get()?.extensions?.fpsMonitor)
    this.setEnabled(enabled)
  }

  onSettingsChanged(nextSettings, prevSettings) {
    const prevExt = prevSettings?.extensions || {}
    const nextExt = nextSettings?.extensions || {}

    if (Boolean(prevExt.fpsMonitor) !== Boolean(nextExt.fpsMonitor)) {
      this.setEnabled(Boolean(nextExt.fpsMonitor))
    } else if (prevExt.fpsPosition !== nextExt.fpsPosition && this.overlayWindow && !this.overlayWindow.isDestroyed()) {
      this._positionOverlay(this.currentDisplay || screen.getPrimaryDisplay())
    }
  }

  setEnabled(flag) {
    const next = Boolean(flag)
    if (next === this.enabled) return
    this.enabled = next
    this.error = ''

    if (!this.enabled) {
      this.foregroundMonitor.removeListener('sample', this._onSample)
      this.foregroundMonitor.removeListener('unavailable', this._onUnavailable)
      this.foregroundMonitor.release(CONSUMER_ID)
      this._stopChild()
      this._destroyOverlay()
      this.currentPid = null
      this.currentProcessName = ''
      this.currentFps = null
      this.currentLow1 = null
      this.state = 'disabled'
      this.emit('status-changed', this.getStatus())
      return
    }

    if (!fs.existsSync(PRESENTMON_EXE)) {
      this.state = 'missingExe'
      this.error = '未找到 PresentMon-2.6.0-x64.exe'
      this.emit('status-changed', this.getStatus())
      return
    }

    this.foregroundMonitor.on('sample', this._onSample)
    this.foregroundMonitor.on('unavailable', this._onUnavailable)
    const ok = this.foregroundMonitor.acquire(CONSUMER_ID)
    if (!ok) {
      this.state = 'unavailable'
      this.error = this.foregroundMonitor.getStatus().error || 'koffi 不可用'
    } else {
      this.state = 'waiting'
    }
    this.emit('status-changed', this.getStatus())
  }

  recheckPermission() {
    if (!this.enabled) return this.getStatus()
    if (!fs.existsSync(PRESENTMON_EXE)) {
      this.state = 'missingExe'
      this.error = '未找到 PresentMon-2.6.0-x64.exe'
      this.emit('status-changed', this.getStatus())
      return this.getStatus()
    }
    this._stopChild()
    this._hideOverlay()
    this.currentPid = null
    this.currentProcessName = ''
    this.currentFps = null
    this.currentLow1 = null
    this.error = ''
    this.state = this.foregroundMonitor.isAvailable() ? 'waiting' : 'unavailable'
    this.emit('status-changed', this.getStatus())
    return this.getStatus()
  }

  stop() {
    this.setEnabled(false)
    this._stopChild()
    this._destroyOverlay()
  }

  getStatus() {
    let statusText = '未开启'
    if (this.state === 'waiting') {
      statusText = '等待全屏程序'
    } else if (this.state === 'monitoring') {
      const proc = this.currentProcessName || (this.currentPid ? `PID ${this.currentPid}` : '全屏程序')
      statusText = this.currentFps !== null ? `正在监测 ${proc} ${this.currentFps} FPS` : `正在监测 ${proc}`
    } else if (this.state === 'needPermission') {
      statusText = '需要权限'
    } else if (this.state === 'unavailable') {
      statusText = '不可用（koffi 加载失败）'
    } else if (this.state === 'missingExe') {
      statusText = '未找到 PresentMon'
    }

    return {
      enabled: this.enabled,
      state: this.state,
      statusText,
      pid: this.currentPid,
      processName: this.currentProcessName,
      fps: this.currentFps,
      low1: this.currentLow1,
      error: this.error,
      permissionCommand: PERMISSION_CMD,
      position: this.settingsStore.get()?.extensions?.fpsPosition || 'top-right',
    }
  }

  _handleUnavailable(payload) {
    if (!this.enabled) return
    this._stopChild()
    this._hideOverlay()
    this.state = 'unavailable'
    this.error = payload?.error || 'koffi 不可用'
    this.emit('status-changed', this.getStatus())
  }

  _handleSample(sample) {
    if (!this.enabled || !sample) return
    if (this.state === 'needPermission' || this.state === 'missingExe') return

    const isTarget = Boolean(sample.isGameFullscreen && sample.pid > 0 && !sample.isOwnProcess)
    if (!isTarget) {
      if (this.currentPid !== null || this.child) {
        this._detachCurrent()
      }
      return
    }

    this.currentDisplay = sample.display || screen.getPrimaryDisplay()

    if (sample.pid !== this.currentPid) {
      this._attachToPid(sample.pid, this.currentDisplay)
    } else if (this.overlayWindow && !this.overlayWindow.isDestroyed() && this.overlayWindow.isVisible()) {
      this._positionOverlay(this.currentDisplay)
    }
  }

  _detachCurrent() {
    this._stopChild()
    this._hideOverlay()
    this.currentPid = null
    this.currentProcessName = ''
    this.currentFps = null
    this.currentLow1 = null
    this.samples = []
    if (this.enabled && this.state !== 'needPermission' && this.state !== 'unavailable') {
      this.state = 'waiting'
      this.emit('status-changed', this.getStatus())
    }
  }

  _lookupProcessName(pid) {
    execFile(
      'tasklist.exe',
      ['/FI', `PID eq ${Number(pid)}`, '/FO', 'CSV', '/NH'],
      { timeout: 3500, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err || this.currentPid !== pid) return
        const m = String(stdout || '').match(/^"([^"]+)","(\d+)"/)
        if (m && Number(m[2]) === pid) {
          this.currentProcessName = m[1]
          this.emit('status-changed', this.getStatus())
        }
      }
    )
  }

  _attachToPid(pid, display) {
    this._stopChild({ cleanupSession: false })
    this._hideOverlay()

    this.currentPid = pid
    this.currentProcessName = `PID ${pid}`
    this.currentDisplay = display || screen.getPrimaryDisplay()
    this.currentFps = null
    this.currentLow1 = null
    this.stdoutRemainder = ''
    this.frameTimeCol = -1
    this.receivedData = false
    this.samples = []
    this.lastOverlayPushMs = 0
    this.lastPanelNotifyMs = 0

    this._lookupProcessName(pid)

    const spawnedAt = Date.now()
    let permissionDenied = false
    let stderrSnippet = ''

    let child = null
    try {
      child = spawn(
        PRESENTMON_EXE,
        [
          '--process_id',
          String(pid),
          '--output_stdout',
          '--no_console_stats',
          '--stop_existing_session',
          '--session_name',
          'pet3_fps',
          '--v1_metrics',
        ],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      )
    } catch (err) {
      this.state = 'waiting'
      this.error = err?.message || '启动 PresentMon 失败'
      this.currentPid = null
      this.emit('status-changed', this.getStatus())
      return
    }

    this.child = child
    this.state = 'monitoring'
    this.emit('status-changed', this.getStatus())

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (this.child !== child) return
      if (PERMISSION_ERROR_RE.test(chunk)) {
        permissionDenied = true
      }
      this._onStdoutChunk(chunk)
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      if (this.child !== child) return
      stderrSnippet = (stderrSnippet + chunk).slice(-512)
      if (PERMISSION_ERROR_RE.test(chunk)) {
        permissionDenied = true
      }
    })

    child.on('error', err => {
      if (this.child !== child) return
      this.child = null
      this._hideOverlay()
      this.currentPid = null
      this.error = err?.message || 'PresentMon 运行异常'
      this.state = 'waiting'
      this.emit('status-changed', this.getStatus())
    })

    child.on('exit', code => {
      const wasKilledByUs = this._killingChild === child
      if (wasKilledByUs) {
        this._killingChild = null
        return
      }
      if (this.child !== child) return
      this.child = null
      this._hideOverlay()

      const quickFail = !this.receivedData && Date.now() - spawnedAt < 3500 && code !== 0
      if (permissionDenied || quickFail) {
        this.state = 'needPermission'
        this.error = /access\s+denied/i.test(stderrSnippet) || !stderrSnippet.trim()
          ? '缺少系统性能计数权限（access denied）'
          : (stderrSnippet.split(/\r?\n/).find(l => /error/i.test(l)) || stderrSnippet.trim().split(/\r?\n/)[0]).trim()
        this.currentPid = null
        this.currentProcessName = ''
        this.currentFps = null
        this.currentLow1 = null
        this.emit('status-changed', this.getStatus())
        return
      }

      this.currentPid = null
      this.currentProcessName = ''
      this.currentFps = null
      this.currentLow1 = null
      if (this.enabled) {
        this.state = 'waiting'
        this.emit('status-changed', this.getStatus())
      }
    })
  }

  _stopChild({ cleanupSession = true } = {}) {
    const child = this.child
    if (!child) return
    this.child = null
    this._killingChild = child
    try {
      child.kill()
    } catch {
      // 忽略
    }
    // 强杀 PresentMon 不会关掉它开的 ETW 跟踪会话；遗留的会话会占着显卡事件，
    // 导致之后（包括别的程序）再开的 PresentMon 收不到帧。用 logman 把它停掉。
    // 马上要换目标重启时不清（新进程自带 --stop_existing_session，清了反而可能误停新会话）。
    // detached + unref：程序退出时也能跑完。
    if (!cleanupSession) return
    try {
      const cleaner = spawn('logman.exe', ['stop', 'pet3_fps', '-ets'], {
        windowsHide: true,
        detached: true,
        stdio: 'ignore',
      })
      cleaner.on('error', () => {})
      cleaner.unref()
    } catch {
      // 忽略
    }
  }

  _onStdoutChunk(chunk) {
    const text = this.stdoutRemainder + String(chunk || '')
    const lines = text.split(/\r?\n/)
    this.stdoutRemainder = lines.pop() || ''
    if (this.stdoutRemainder.length > 65536) this.stdoutRemainder = ''

    const now = Date.now()
    let gotFrame = false

    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line || !line.includes(',')) continue
      const cols = line.split(',')

      if (this.frameTimeCol < 0) {
        const idx = findFrameTimeColumn(cols)
        if (idx >= 0) {
          this.frameTimeCol = idx
        }
        continue
      }

      if (cols.length <= this.frameTimeCol) continue
      const ms = parseFloat(cols[this.frameTimeCol])
      if (!Number.isFinite(ms) || ms <= 0 || ms > 5000) continue

      this.receivedData = true
      this.samples.push({ ts: now, ms })
      gotFrame = true
    }

    if (!gotFrame) return

    // 滑动 1 秒窗口
    const cutoff = now - WINDOW_MS
    while (this.samples.length && this.samples[0].ts < cutoff) {
      this.samples.shift()
    }

    if (now - this.lastOverlayPushMs < OVERLAY_UPDATE_INTERVAL_MS) return
    if (this.samples.length < 2) return

    let sumMs = 0
    const frameTimes = new Array(this.samples.length)
    for (let i = 0; i < this.samples.length; i++) {
      const v = this.samples[i].ms
      sumMs += v
      frameTimes[i] = v
    }
    if (sumMs <= 0) return

    const fps = Math.max(1, Math.round((this.samples.length / sumMs) * 1000))

    // 1% low FPS：取最慢的 1% 帧的平均帧时间倒数
    frameTimes.sort((a, b) => b - a)
    const worstCount = Math.max(1, Math.ceil(frameTimes.length * 0.01))
    let worstSum = 0
    for (let i = 0; i < worstCount; i++) worstSum += frameTimes[i]
    const low1 = Math.max(1, Math.round(1000 / (worstSum / worstCount)))

    this.currentFps = fps
    this.currentLow1 = low1
    this.lastOverlayPushMs = now

    this._showAndUpdateOverlay({ fps, low1, processName: this.currentProcessName })

    if (now - this.lastPanelNotifyMs >= PANEL_NOTIFY_INTERVAL_MS) {
      this.lastPanelNotifyMs = now
      this.emit('status-changed', this.getStatus())
    }
  }

  _ensureOverlayWindow() {
    if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
      return this.overlayWindow
    }

    const pos = this._computeOverlayPosition(this.currentDisplay || screen.getPrimaryDisplay())
    const win = new BrowserWindow({
      x: pos.x,
      y: pos.y,
      width: OVERLAY_W,
      height: OVERLAY_H,
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false,
      resizable: false,
      movable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      hasShadow: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: FPS_OVERLAY_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    win.setIgnoreMouseEvents(true)
    win.setAlwaysOnTop(true, 'screen-saver')
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', e => e.preventDefault())

    win.on('closed', () => {
      if (this.overlayWindow === win) {
        this.overlayWindow = null
      }
    })

    win.webContents.once('did-finish-load', () => {
      if (!win.isDestroyed() && this.lastOverlayPayload) {
        win.webContents.send('fps-overlay:update', this.lastOverlayPayload)
      }
    })

    win.loadFile(FPS_OVERLAY_HTML)
    this.overlayWindow = win
    return win
  }

  _computeOverlayPosition(display) {
    const b = (display || screen.getPrimaryDisplay()).bounds
    const posMode = this.settingsStore.get()?.extensions?.fpsPosition || 'top-right'
    const x = posMode === 'top-left' ? b.x + OVERLAY_MARGIN : b.x + b.width - OVERLAY_W - OVERLAY_MARGIN
    const y = b.y + OVERLAY_MARGIN
    return { x: Math.round(x), y: Math.round(y) }
  }

  _positionOverlay(display) {
    if (!this.overlayWindow || this.overlayWindow.isDestroyed()) return
    const pos = this._computeOverlayPosition(display)
    this.overlayWindow.setBounds({ x: pos.x, y: pos.y, width: OVERLAY_W, height: OVERLAY_H })
  }

  _showAndUpdateOverlay(payload) {
    if (!this.enabled) return
    this.lastOverlayPayload = payload
    const win = this._ensureOverlayWindow()
    if (!win || win.isDestroyed()) return
    this._positionOverlay(this.currentDisplay || screen.getPrimaryDisplay())
    if (!win.isVisible()) {
      win.showInactive()
    }
    if (!win.webContents.isLoading()) {
      win.webContents.send('fps-overlay:update', payload)
    }
  }

  _hideOverlay() {
    if (this.overlayWindow && !this.overlayWindow.isDestroyed() && this.overlayWindow.isVisible()) {
      this.overlayWindow.hide()
    }
  }

  _destroyOverlay() {
    if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
      try {
        this.overlayWindow.destroy()
      } catch {
        // 忽略
      }
    }
    this.overlayWindow = null
  }
}

module.exports = {
  PRESENTMON_EXE,
  PERMISSION_CMD,
  FpsMonitorManager,
}
