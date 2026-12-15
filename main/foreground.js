'use strict'

const EventEmitter = require('events')
const { app, screen } = require('electron')

const POLL_INTERVAL_MS = 2000
const SHELL_IGNORE_CLASSES = new Set([
  'Progman',
  'WorkerW',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'DV2ControlHost',
  'SysShadow',
])

class ForegroundMonitor extends EventEmitter {
  constructor() {
    super()
    this.consumers = new Set()
    this.timer = null
    this.koffiState = 'unloaded' // 'unloaded' | 'ready' | 'unavailable'
    this.koffiError = ''
    this.api = null
    this.lastSample = null
  }

  _ensureKoffi() {
    if (this.koffiState === 'ready') return true
    if (this.koffiState === 'unavailable') return false

    try {
      const koffi = require('koffi')
      const shell32 = koffi.load('shell32.dll')
      const user32 = koffi.load('user32.dll')

      const SHQueryUserNotificationState = shell32.func(
        'int __stdcall SHQueryUserNotificationState(_Out_ int *pquns)'
      )
      const GetForegroundWindow = user32.func('void * __stdcall GetForegroundWindow()')
      const GetWindowThreadProcessId = user32.func(
        'uint32_t __stdcall GetWindowThreadProcessId(void *hWnd, _Out_ uint32_t *pid)'
      )

      // 可选能力：用于检测无边框全屏窗口并过滤桌面壳窗口
      let GetWindowRect = null
      let GetClassNameA = null
      try {
        koffi.struct('PET3_WIN_RECT', {
          left: 'long',
          top: 'long',
          right: 'long',
          bottom: 'long',
        })
        GetWindowRect = user32.func('bool __stdcall GetWindowRect(void *hWnd, _Out_ PET3_WIN_RECT *lpRect)')
      } catch {
        GetWindowRect = null
      }
      try {
        GetClassNameA = user32.func('int __stdcall GetClassNameA(void *hWnd, _Out_ uint8_t *lpClassName, int nMaxCount)')
      } catch {
        GetClassNameA = null
      }

      this.api = {
        SHQueryUserNotificationState,
        GetForegroundWindow,
        GetWindowThreadProcessId,
        GetWindowRect,
        GetClassNameA,
      }
      this.koffiState = 'ready'
      this.koffiError = ''
      return true
    } catch (err) {
      this.koffiState = 'unavailable'
      this.koffiError = err?.message || 'koffi 模块不可用'
      console.warn('[pet3:foreground] koffi 加载失败，前台检测功能不可用:', this.koffiError)
      this.emit('unavailable', { error: this.koffiError })
      return false
    }
  }

  isAvailable() {
    return this.koffiState !== 'unavailable'
  }

  getStatus() {
    return {
      available: this.koffiState !== 'unavailable',
      loaded: this.koffiState === 'ready',
      error: this.koffiError,
      activeConsumers: Array.from(this.consumers),
    }
  }

  acquire(consumerId) {
    if (!consumerId) return false
    this.consumers.add(consumerId)

    if (!this._ensureKoffi()) {
      this.emit('unavailable', { error: this.koffiError })
      return false
    }

    if (!this.timer) {
      this._poll()
      this.timer = setInterval(() => this._poll(), POLL_INTERVAL_MS)
    }
    return true
  }

  release(consumerId) {
    if (!consumerId) return
    this.consumers.delete(consumerId)
    if (this.consumers.size === 0) {
      this._stopTimer()
    }
  }

  stopAll() {
    this.consumers.clear()
    this._stopTimer()
  }

  _stopTimer() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.lastSample = null
  }

  _isOwnAppPid(pid) {
    if (!pid || pid <= 0) return false
    if (pid === process.pid) return true
    try {
      const metrics = app.getAppMetrics()
      return metrics.some(m => m.pid === pid)
    } catch {
      return false
    }
  }

  _checkWindowRectFullscreen(hwnd) {
    if (!hwnd || !this.api?.GetWindowRect) {
      return { isRectFullscreen: false, display: null }
    }

    try {
      if (this.api.GetClassNameA) {
        const clsBuf = Buffer.alloc(128)
        const len = this.api.GetClassNameA(hwnd, clsBuf, clsBuf.length)
        if (len > 0) {
          const clsName = clsBuf.subarray(0, len).toString('ascii')
          if (SHELL_IGNORE_CLASSES.has(clsName)) {
            return { isRectFullscreen: false, display: null }
          }
        }
      }

      const rect = { left: 0, top: 0, right: 0, bottom: 0 }
      const ok = this.api.GetWindowRect(hwnd, rect)
      if (!ok) return { isRectFullscreen: false, display: null }

      const width = rect.right - rect.left
      const height = rect.bottom - rect.top
      if (width < 320 || height < 240) {
        return { isRectFullscreen: false, display: null }
      }

      let dipRect = { x: rect.left, y: rect.top, width, height }
      if (typeof screen.screenToDipRect === 'function') {
        try {
          dipRect = screen.screenToDipRect(null, dipRect)
        } catch {
          // 回退使用原始矩形
        }
      }

      const display = screen.getDisplayMatching(dipRect) || screen.getPrimaryDisplay()
      if (!display) return { isRectFullscreen: false, display: null }

      const b = display.bounds
      const tol = 2
      const matchDip =
        Math.abs(dipRect.x - b.x) <= tol &&
        Math.abs(dipRect.y - b.y) <= tol &&
        Math.abs(dipRect.width - b.width) <= tol &&
        Math.abs(dipRect.height - b.height) <= tol

      return { isRectFullscreen: matchDip, display }
    } catch {
      return { isRectFullscreen: false, display: null }
    }
  }

  _poll() {
    if (this.koffiState !== 'ready' || !this.api || this.consumers.size === 0) return

    try {
      const qunsOut = [0]
      this.api.SHQueryUserNotificationState(qunsOut)
      const quns = Number(qunsOut[0]) || 0

      const hwnd = this.api.GetForegroundWindow()
      const pidOut = [0]
      if (hwnd) {
        this.api.GetWindowThreadProcessId(hwnd, pidOut)
      }
      const pid = Number(pidOut[0]) || 0
      const isOwnProcess = this._isOwnAppPid(pid)

      const { isRectFullscreen, display } = this._checkWindowRectFullscreen(hwnd)
      const isNotificationFullscreen = quns === 2 || quns === 3 || quns === 4
      const isGameFullscreen = (quns === 2 || quns === 3 || isRectFullscreen) && !isOwnProcess

      const sample = {
        available: true,
        quns,
        pid,
        isOwnProcess,
        isNotificationFullscreen,
        isRectFullscreen,
        isGameFullscreen,
        display: display || screen.getPrimaryDisplay(),
        ts: Date.now(),
      }
      this.lastSample = sample
      this.emit('sample', sample)
    } catch (err) {
      console.warn('[pet3:foreground] 前台检测调用异常:', err?.message)
    }
  }
}

module.exports = {
  ForegroundMonitor,
}
