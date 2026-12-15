'use strict'

const EventEmitter = require('events')

const CONSUMER_ID = 'auto-dnd'
const CONFIRM_TICKS = 2

class AutoDndManager extends EventEmitter {
  constructor(settingsStore, foregroundMonitor) {
    super()
    this.settingsStore = settingsStore
    this.foregroundMonitor = foregroundMonitor

    this.enabled = false
    this.active = false
    this.available = true
    this.error = ''
    this.enterStreak = 0
    this.exitStreak = 0

    this._onSample = sample => this._handleSample(sample)
    this._onUnavailable = payload => this._handleUnavailable(payload)
  }

  startIfEnabled() {
    const enabled = Boolean(this.settingsStore.get()?.extensions?.autoDndFullscreen)
    this.setEnabled(enabled)
  }

  onSettingsChanged(nextSettings, prevSettings) {
    const prev = Boolean(prevSettings?.extensions?.autoDndFullscreen)
    const next = Boolean(nextSettings?.extensions?.autoDndFullscreen)
    if (prev !== next) {
      this.setEnabled(next)
    }
  }

  setEnabled(flag) {
    const next = Boolean(flag)
    if (next === this.enabled) return
    this.enabled = next
    this.enterStreak = 0
    this.exitStreak = 0

    if (this.enabled) {
      this.foregroundMonitor.on('sample', this._onSample)
      this.foregroundMonitor.on('unavailable', this._onUnavailable)
      const ok = this.foregroundMonitor.acquire(CONSUMER_ID)
      this.available = ok
      if (!ok) {
        this.error = this.foregroundMonitor.getStatus().error || '系统前台检测不可用'
      } else {
        this.error = ''
      }
    } else {
      this.foregroundMonitor.removeListener('sample', this._onSample)
      this.foregroundMonitor.removeListener('unavailable', this._onUnavailable)
      this.foregroundMonitor.release(CONSUMER_ID)
      this.error = ''
      if (this.active) {
        this.active = false
        this.emit('active-changed', false)
      }
    }

    this.emit('status-changed', this.getStatus())
  }

  stop() {
    this.setEnabled(false)
  }

  isActive() {
    return Boolean(this.active)
  }

  getStatus() {
    let statusText = '未开启'
    if (this.enabled) {
      if (!this.available) {
        statusText = '不可用（koffi 加载失败）'
      } else if (this.active) {
        statusText = '全屏中，已自动隐藏'
      } else {
        statusText = '监测中（当前非全屏）'
      }
    }
    return {
      enabled: this.enabled,
      active: this.active,
      available: this.available,
      error: this.error,
      statusText,
    }
  }

  _handleUnavailable(payload) {
    if (!this.enabled) return
    this.available = false
    this.error = payload?.error || 'koffi 不可用'
    if (this.active) {
      this.active = false
      this.emit('active-changed', false)
    }
    this.emit('status-changed', this.getStatus())
  }

  _handleSample(sample) {
    if (!this.enabled || !sample) return
    this.available = true
    this.error = ''

    // SHQueryUserNotificationState 为 2/3/4 视为全屏（忽略本程序自身全屏遮罩窗口）
    const isFullscreen = Boolean(sample.isNotificationFullscreen && !sample.isOwnProcess)

    if (!this.active) {
      if (isFullscreen) {
        this.enterStreak += 1
        this.exitStreak = 0
        if (this.enterStreak >= CONFIRM_TICKS) {
          this.enterStreak = 0
          this.active = true
          this.emit('active-changed', true)
          this.emit('status-changed', this.getStatus())
        }
      } else {
        this.enterStreak = 0
      }
    } else {
      if (!isFullscreen) {
        this.exitStreak += 1
        this.enterStreak = 0
        if (this.exitStreak >= CONFIRM_TICKS) {
          this.exitStreak = 0
          this.active = false
          this.emit('active-changed', false)
          this.emit('status-changed', this.getStatus())
        }
      } else {
        this.exitStreak = 0
      }
    }
  }
}

module.exports = {
  AutoDndManager,
}
