'use strict'

// 喝水 / 起身休息提醒，以及专注计时。由某一位在场的角色开口提醒；没有人在场时改用系统通知。

const fs = require('fs')
const path = require('path')
const EventEmitter = require('events')
const { powerMonitor } = require('electron')
const { CHARACTER_IDS } = require('./settings')

const LINES_PATH = path.join(__dirname, '..', 'characters', 'reminders.json')
const TICK_MS = 30 * 1000
const MINUTE_MS = 60 * 1000
// 这么久没碰键盘鼠标就当作离开了座位
const AWAY_SEC = 5 * 60
// 电脑睡眠会让长定时器迟到，所以最多隔这么久核对一次剩余时间
const MAX_TIMER_MS = 15 * 1000
const BUBBLE_MS = 9000

const NOTIFY_TITLES = {
  water: '该喝水啦',
  rest: '起来活动一下吧',
  focusStart: '专注开始',
  focusEnd: '专注完成',
  breakEnd: '休息结束',
}

function pick(list) {
  return list[Math.floor(Math.random() * list.length)]
}

class ReminderManager extends EventEmitter {
  constructor(settingsStore, stageManager, director, { isDnd, notify }) {
    super()
    this.settingsStore = settingsStore
    this.stageManager = stageManager
    this.director = director
    this.isDnd = isDnd
    this.notify = notify

    this.phase = 'idle' // 'idle' | 'focus' | 'break'
    this.endsAt = 0
    this.totalMs = 0
    this.phaseTimer = null

    this.waterMs = 0
    this.restMs = 0
    this.tickTimer = null
    this.lastTickAt = 0
    this.lastSpeaker = null

    try {
      this.scripts = JSON.parse(fs.readFileSync(LINES_PATH, 'utf8'))
    } catch (err) {
      console.error('[pet3:reminders] 读取 reminders.json 失败:', err.message)
      this.scripts = {}
    }
  }

  _config() {
    return this.settingsStore.get().reminders
  }

  start() {
    this._syncTick(this._config())
  }

  stop() {
    clearInterval(this.tickTimer)
    clearTimeout(this.phaseTimer)
    this.tickTimer = null
    this.phaseTimer = null
  }

  onSettingsChanged(next, prev) {
    const a = next.reminders
    const b = prev.reminders
    if (a.water !== b.water) this.waterMs = 0
    if (a.rest !== b.rest) this.restMs = 0
    this._syncTick(a)
    if (a.focusQuiet !== b.focusQuiet) this._syncQuiet()
    if (JSON.stringify(a) !== JSON.stringify(b)) this.emit('status-changed')
  }

  getStatus() {
    const cfg = this._config()
    const minutesLeft = (on, total, usedMs) => (on ? Math.max(1, Math.ceil(total - usedMs / MINUTE_MS)) : null)
    return {
      phase: this.phase,
      endsAt: this.endsAt,
      totalMs: this.totalMs,
      waterInMin: minutesLeft(cfg.water, cfg.waterMin, this.waterMs),
      restInMin: minutesLeft(cfg.rest, cfg.restMin, this.restMs),
    }
  }

  // ---- 专注计时 ----
  startFocus() {
    const { focusMin } = this._config()
    this._enterPhase('focus', focusMin)
    this._announce('focusStart', { min: focusMin, urgent: true })
    return this.getStatus()
  }

  stopFocus() {
    this._enterPhase('idle', 0)
    return this.getStatus()
  }

  isQuiet() {
    return this.phase === 'focus' && this._config().focusQuiet
  }

  _enterPhase(phase, minutes) {
    clearTimeout(this.phaseTimer)
    this.phase = phase
    this.totalMs = minutes * MINUTE_MS
    this.endsAt = phase === 'idle' ? 0 : Date.now() + this.totalMs
    this._syncQuiet()
    this._armPhaseTimer()
    this.emit('status-changed')
  }

  _armPhaseTimer() {
    if (this.phase === 'idle') return
    const left = this.endsAt - Date.now()
    this.phaseTimer = setTimeout(() => {
      if (Date.now() < this.endsAt) this._armPhaseTimer()
      else this._finishPhase()
    }, Math.max(0, Math.min(left, MAX_TIMER_MS)))
  }

  _finishPhase() {
    if (this.phase === 'focus') {
      const { breakMin } = this._config()
      this.restMs = 0
      this._enterPhase('break', breakMin)
      this._announce('focusEnd', { min: breakMin, urgent: true })
    } else {
      this._enterPhase('idle', 0)
      this._announce('breakEnd', { urgent: true })
    }
  }

  _syncQuiet() {
    const quiet = this.isQuiet()
    this.director.setQuiet(quiet)
    this.stageManager.broadcastToPets('pet:runtime-state', { quiet })
  }

  // ---- 喝水与休息 ----
  _syncTick(cfg) {
    const wanted = cfg.water || cfg.rest
    if (wanted && !this.tickTimer) {
      this.lastTickAt = Date.now()
      this.tickTimer = setInterval(() => this._tick(), TICK_MS)
    } else if (!wanted && this.tickTimer) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
  }

  _tick() {
    const now = Date.now()
    // 睡眠醒来后的第一拍会跨很久，那段时间人不在电脑前，不计入
    const elapsed = Math.min(now - this.lastTickAt, TICK_MS * 2)
    this.lastTickAt = now
    const cfg = this._config()

    if (powerMonitor.getSystemIdleTime() >= AWAY_SEC) {
      this.restMs = 0 // 人已经离开座位，等于休息过了
      return
    }
    if (cfg.water) this.waterMs += elapsed
    if (cfg.rest && this.phase !== 'break') this.restMs += elapsed

    // 专注、勿扰或全屏时先攒着，结束后再提醒
    if (this.phase !== 'focus' && !this.isDnd()) {
      if (cfg.rest && this.restMs >= cfg.restMin * MINUTE_MS) {
        if (this._announce('rest')) this.restMs = 0
      } else if (cfg.water && this.waterMs >= cfg.waterMin * MINUTE_MS) {
        if (this._announce('water')) this.waterMs = 0
      }
    }
    this.emit('status-changed')
  }

  // ---- 找一位来开口 ----
  _announce(kind, { min = 0, urgent = false } = {}) {
    const script = this.scripts[kind]
    if (!script) return false
    const lineFor = id => pick(script.lines[id]).replace('{min}', String(min))

    const visible = CHARACTER_IDS.filter(id => this.stageManager.isPetVisible(id))
    if (!visible.length) {
      this.notify(NOTIFY_TITLES[kind], lineFor(pick(CHARACTER_IDS)))
      return true
    }

    const readiness = new Map(visible.map(id => [id, this.director.getReminderReadiness(id)]))
    const byState = state => visible.filter(id => readiness.get(id) === state)
    let pool = byState('free')
    if (!pool.length) pool = byState('busy')
    if (!pool.length && urgent) pool = visible
    if (!pool.length) return false // 都在演小剧场，下一拍再说

    const fresh = pool.filter(id => id !== this.lastSpeaker)
    const speaker = pick(fresh.length ? fresh : pool)
    this.lastSpeaker = speaker
    this.stageManager.sendToPet(speaker, 'pet:reminder', {
      text: lineFor(speaker),
      poses: script.poses,
      durationMs: BUBBLE_MS,
    })
    return true
  }
}

module.exports = { ReminderManager }
