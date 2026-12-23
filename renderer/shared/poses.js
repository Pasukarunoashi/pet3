/**
 * 统一角色状态机、待机随机调度、节日/时段问候、点击策略（三个角色共用）
 */
;(function (root) {
  'use strict'

  const RAPID_CLICK_WINDOW_MS = 2600
  const POUT_CLICK_THRESHOLD = 4
  const FESTIVAL_PRIORITY = 0.72
  const LISTEN_TO_THINKING_MS = 1800
  const POST_TOOL_TO_THINKING_MS = 1500
  const WAKE_EXIT_RATE = 2.0
  // 会持续很久的动作：声音只响一遍，同一段在这段时间内不重复，免得干活时每 10 秒响一次
  // asking 是在等用户，每次都要响，但不循环
  const AUDIO_ONCE_GAP_MS = {
    asking: 0,
    ...Object.fromEntries(
      ['thinking', 'listening', 'reading', 'writing', 'searching', 'running', 'working', 'busy', 'swamped', 'delegating', 'compact', 'sleeping'].map(p => [p, 60 * 1000])
    ),
  }

  const POSE_LABELS = {
    idle: '待机中',
    sleeping: '打盹中',
    drag: '被拎起中',
    pat: '被摸摸头',
    pout: '傲娇生气中',
    shy: '害羞中',
    surprised: '吓了一跳',
    listening: '聆听中',
    thinking: '思考中',
    reading: '阅读中',
    writing: '写代码中',
    running: '执行命令中',
    searching: '查资料中',
    delegating: '派活中',
    asking: '等待回复中',
    busy: '忙碌处理中',
    swamped: '忙不过来',
    working: '工作中',
    compact: '整理归档中',
    happy: '开心庆祝中',
    proud: '得意洋洋',
    oops: '遇到小状况',
    sorry: '认错中',
    bye: '挥手道别',
    wake: '刚睡醒',
    preview: '预览动作中',
    quota: '查看额度中',
  }

  const FESTIVALS = [
    { id: 'newyear', pose: 'fest_newyear', calendar: 'solar', month: 1, day: 1, daysBefore: 1, daysAfter: 2 },
    { id: 'spring', pose: 'fest_spring', calendar: 'lunar', month: 1, day: 1, daysBefore: 2, daysAfter: 7 },
    { id: 'lantern', pose: 'fest_lantern', calendar: 'lunar', month: 1, day: 15, daysBefore: 2, daysAfter: 2 },
    { id: 'dragonboat', pose: 'fest_dragonboat', calendar: 'lunar', month: 5, day: 5, daysBefore: 2, daysAfter: 2 },
    { id: 'qixi', pose: 'fest_qixi', calendar: 'lunar', month: 7, day: 7, daysBefore: 2, daysAfter: 2 },
    { id: 'midautumn', pose: 'fest_midautumn', calendar: 'lunar', month: 8, day: 15, daysBefore: 3, daysAfter: 2 },
    { id: 'chongyang', pose: 'fest_chongyang', calendar: 'lunar', month: 9, day: 9, daysBefore: 2, daysAfter: 2 },
    { id: 'halloween', pose: 'fest_halloween', calendar: 'solar', month: 10, day: 31, daysBefore: 3, daysAfter: 2 },
    { id: 'christmas', pose: 'fest_christmas', calendar: 'solar', month: 12, day: 25, daysBefore: 3, daysAfter: 3 },
  ]

  const ZH_MONTH_MAP = {
    正: 1, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 冬: 11, 十二: 12, 腊: 12,
  }

  let lunarFormatter = null
  try {
    lunarFormatter = new Intl.DateTimeFormat('en-u-ca-chinese', { month: 'numeric', day: 'numeric' })
  } catch {
    lunarFormatter = null
  }

  function getLunarMonthDay(date) {
    if (!lunarFormatter) return null
    try {
      const parts = lunarFormatter.formatToParts(date)
      const monthPart = parts.find(p => p.type === 'month')?.value || ''
      const dayPart = parts.find(p => p.type === 'day')?.value || ''
      if (/bis|闰/i.test(monthPart)) return null
      let month = parseInt(monthPart.replace(/^M0*/i, ''), 10)
      if (!Number.isFinite(month)) {
        month = ZH_MONTH_MAP[monthPart.replace(/月$/, '')] || NaN
      }
      const day = parseInt(dayPart, 10)
      if (!Number.isFinite(month) || !Number.isFinite(day)) return null
      return { month, day }
    } catch {
      return null
    }
  }

  function isWithinFestival(fest, now = new Date()) {
    const year = now.getFullYear()
    const monthIdx = now.getMonth()
    const dayOfMonth = now.getDate()
    for (let offset = -fest.daysAfter; offset <= fest.daysBefore; offset++) {
      const probe = new Date(year, monthIdx, dayOfMonth + offset)
      if (fest.calendar === 'solar') {
        if (probe.getMonth() + 1 === fest.month && probe.getDate() === fest.day) return true
      } else if (fest.calendar === 'lunar') {
        const md = getLunarMonthDay(probe)
        if (md && md.month === fest.month && md.day === fest.day) return true
      }
    }
    return false
  }

  function getActiveFestivals(now = new Date()) {
    return FESTIVALS.filter(f => isWithinFestival(f, now))
  }

  function pad2(n) {
    return String(n).padStart(2, '0')
  }

  function inMdRange(md, range) {
    return range[0] <= range[1] ? md >= range[0] && md <= range[1] : md >= range[0] || md <= range[1]
  }

  function matchesWhen(when, now = new Date()) {
    if (!when || typeof when !== 'object') return true
    if (Array.isArray(when.months) && !when.months.includes(now.getMonth() + 1)) return false
    if (Array.isArray(when.hours)) {
      const h = now.getHours()
      if (!when.hours.some(([a, b]) => h >= a && h < b)) return false
    }
    if (Array.isArray(when.dates) && when.dates.length === 2) {
      const md = `${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
      if (!inMdRange(md, when.dates)) return false
    }
    if (Array.isArray(when.lunar) && when.lunar.length === 2) {
      const lmd = getLunarMonthDay(now)
      if (!lmd) return false
      const md = `${pad2(lmd.month)}-${pad2(lmd.day)}`
      if (!inMdRange(md, when.lunar)) return false
    }
    return true
  }

  function getTimeSlot(now = new Date()) {
    const h = now.getHours()
    if (h >= 5 && h < 11) return 'morning'
    if (h >= 11 && h < 14) return 'noon'
    if (h >= 14 && h < 18) return 'afternoon'
    if (h >= 18 && h < 23) return 'evening'
    return 'night'
  }

  function slotDayKey(now = new Date()) {
    const shifted = new Date(now.getTime() - 5 * 3600 * 1000)
    return `${shifted.getFullYear()}-${pad2(shifted.getMonth() + 1)}-${pad2(shifted.getDate())}:${getTimeSlot(now)}`
  }

  function pick(list) {
    if (!Array.isArray(list) || !list.length) return null
    return list[Math.floor(Math.random() * list.length)]
  }

  function clipBaseName(relPath) {
    const clean = String(relPath || '').replace(/\\/g, '/')
    const idx = clean.lastIndexOf('/')
    return idx >= 0 ? clean.slice(idx + 1) : clean
  }

  class ClickTracker {
    constructor() {
      this.stamps = []
    }

    register(now = Date.now()) {
      this.stamps.push(now)
      this.stamps = this.stamps.filter(t => now - t <= RAPID_CLICK_WINDOW_MS)
      if (this.stamps.length >= POUT_CLICK_THRESHOLD) {
        return { kind: 'pout', count: this.stamps.length }
      }
      return { kind: 'pat', count: this.stamps.length }
    }

    reset() {
      this.stamps = []
    }
  }

  function playSquash(el) {
    if (!el || typeof el.animate !== 'function') return
    el.getAnimations().forEach(a => a.cancel())
    el.animate(
      [
        { transform: 'scale(1, 1)' },
        { transform: 'scale(1.07, 0.86)', offset: 0.32 },
        { transform: 'scale(0.97, 1.04)', offset: 0.72 },
        { transform: 'scale(1, 1)' },
      ],
      { duration: 220, easing: 'cubic-bezier(0.25, 0.9, 0.4, 1.2)' }
    )
  }

  class PoseController {
    constructor(options = {}) {
      this.id = options.id
      this.character = options.character
      this.player = options.player
      this.say = typeof options.say === 'function' ? options.say : () => {}
      this.onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {}
      this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {}
      this.onSceneClipEnded = typeof options.onSceneClipEnded === 'function' ? options.onSceneClipEnded : () => {}
      this.impactEl = options.impactEl || null

      this.settings = options.settings || null
      this.charSettings = this.settings?.characters?.[this.id] || {
        chatIntervalSec: 65,
        sleepMinutes: 10,
        disabledIdleClips: [],
      }
      this.dnd = Boolean(this.settings?.general?.dnd)
      this.autoDnd = Boolean(options.autoDnd)
      this.quiet = Boolean(options.quiet)
      this.interactionFreq = Number(this.settings?.interactions?.frequency) || 1.0
      this.disabledClips = new Set(this.charSettings.disabledIdleClips || [])

      this.currentPose = 'idle'
      this.currentClip = null
      this.currentPoseSpec = null
      this.exiting = false
      this.externalWorkPose = null
      this.isDragging = false
      this.isQuitting = false
      this.sceneHeld = false
      this.chatBusy = false
      this.scenePlayToken = null
      this.lastActive = Date.now()
      this.lastIdlePose = null
      this.lastPatClip = null

      this.clickTracker = new ClickTracker()
      this.idleTimer = null
      this.cycleMsTimer = null
      this.thinkTimer = null
      this.sleepCheckInterval = null
    }

    start() {
      this._setPoseInternal('idle', { silent: true })
      this._scheduleIdle()

      this.sleepCheckInterval = setInterval(() => this._periodicCheck(), 15000)

      setTimeout(() => {
        if (!this.isDragging && !this.isQuitting && !this.isDnd() && !this.externalWorkPose) {
          this.tryTimeGreeting(true)
        }
      }, 450)
    }

    isDnd() {
      return Boolean(this.dnd || this.autoDnd)
    }

    setAutoDnd(enabled) {
      const wasDnd = this.isDnd()
      this.autoDnd = Boolean(enabled)
      const nowDnd = this.isDnd()

      this.player.setSoundConfig({
        enabled: Boolean(this.charSettings.soundEnabled) && !nowDnd,
        volume: (Number(this.charSettings.volume) || 65) / 100,
      })

      if (nowDnd || this.sceneHeld) {
        clearTimeout(this.idleTimer)
        this.idleTimer = null
      } else if (wasDnd && !nowDnd) {
        this._scheduleIdle()
      }
    }

    destroy() {
      clearTimeout(this.idleTimer)
      clearTimeout(this.cycleMsTimer)
      clearTimeout(this.thinkTimer)
      clearInterval(this.sleepCheckInterval)
    }

    // 专注计时期间安静陪着：不做随机小动作，也不主动搭话
    setQuiet(enabled) {
      this.quiet = Boolean(enabled)
    }

    applySettings(nextSettings) {
      if (!nextSettings) return
      const wasDnd = this.isDnd()
      const prevChatSec = this.charSettings.chatIntervalSec
      const prevFreq = this.interactionFreq
      this.settings = nextSettings
      this.charSettings = nextSettings.characters?.[this.id] || this.charSettings
      this.dnd = Boolean(nextSettings.general?.dnd)
      this.interactionFreq = Number(nextSettings.interactions?.frequency) || 1.0
      this.disabledClips = new Set(this.charSettings.disabledIdleClips || [])

      const nowDnd = this.isDnd()
      this.player.setSoundConfig({
        enabled: Boolean(this.charSettings.soundEnabled) && !nowDnd,
        volume: (Number(this.charSettings.volume) || 65) / 100,
      })

      if (nowDnd || this.sceneHeld) {
        clearTimeout(this.idleTimer)
        this.idleTimer = null
      } else if (wasDnd || prevChatSec !== this.charSettings.chatIntervalSec || prevFreq !== this.interactionFreq) {
        // 只有节奏真的变了才重新计时；别的设置变更不该把已经等了一半的时间清零
        this._scheduleIdle()
      }
    }

    markActive() {
      this.lastActive = Date.now()
    }

    getPoseSpec(poseName) {
      const spec = this.character?.poses?.[poseName]
      if (!spec || !Array.isArray(spec.clips) || !spec.clips.length) return null
      return spec
    }

    getLines(key) {
      const list = this.character?.lines?.[key]
      return Array.isArray(list) && list.length ? list : []
    }

    pickLineFor(poseName, clip, extraKeys = []) {
      const base = clipBaseName(clip || '')
      const clipLines = this.character?.clipLines?.[base] || this.character?.clipLines?.[clip]
      if (Array.isArray(clipLines) && clipLines.length) {
        return pick(clipLines)
      }
      const primary = this.getLines(poseName)
      if (primary.length) return pick(primary)
      for (const k of extraKeys) {
        const alt = this.getLines(k)
        if (alt.length) return pick(alt)
      }
      return ''
    }

    restPose() {
      if (this.externalWorkPose && this.getPoseSpec(this.externalWorkPose)) {
        return this.externalWorkPose
      }
      return 'idle'
    }

    _describeStatus(poseName, customLabel) {
      if (customLabel) return customLabel
      if (POSE_LABELS[poseName]) return POSE_LABELS[poseName]
      if (poseName.startsWith('greet_')) return '打招呼中'
      if (poseName.startsWith('fest_')) return '庆祝节日中'
      if (poseName.startsWith('quota_')) return '查看额度中'
      return '自由活动中'
    }

    _reportStatus(poseName, customLabel) {
      this.onStatus({
        pose: poseName,
        label: this._describeStatus(poseName, customLabel),
      })
    }

    _leaveCurrentIfNeeded(targetPose, nextFn, rate = 1) {
      const curSpec = this.currentPoseSpec
      if (
        !curSpec?.exit ||
        this.exiting ||
        this.isDragging ||
        this.isQuitting ||
        targetPose === 'drag' ||
        targetPose === 'bye' ||
        (Array.isArray(curSpec.exit.except) && curSpec.exit.except.includes(targetPose))
      ) {
        nextFn()
        return
      }

      this.exiting = true
      clearTimeout(this.cycleMsTimer)
      const ok = this.player.playExit(curSpec.exit, curSpec, rate, () => {
        this.exiting = false
        nextFn()
      })
      if (!ok) {
        this.exiting = false
        nextFn()
      }
    }

    _setPoseInternal(poseName, options = {}) {
      if (this.isQuitting && poseName !== 'bye') return
      clearTimeout(this.cycleMsTimer)
      this.exiting = false

      let effectivePose = poseName
      let spec = this.getPoseSpec(poseName)
      if (!spec && poseName !== 'idle') {
        effectivePose = 'idle'
        spec = this.getPoseSpec('idle')
      }
      if (!spec) return

      let clip = options.clip
      if (!clip) {
        let candidates = spec.clips
        if (options.avoidClip && candidates.length > 1) {
          const filtered = candidates.filter(c => c !== options.avoidClip)
          if (filtered.length) candidates = filtered
        }
        clip = pick(candidates)
      }

      this.currentPose = effectivePose
      this.currentClip = clip
      this.currentPoseSpec = spec

      const isLoop = Boolean(spec.loop) && !spec.once && !spec.cycle
      const isOnce = Boolean(spec.once) || (!spec.loop && !spec.cycle)
      const hasTimedCycle = Boolean(spec.cycle) && Number.isFinite(Number(spec.ms)) && Number(spec.ms) > 0

      if (!options.silent) {
        const line =
          options.line !== undefined
            ? options.line
            : this.pickLineFor(effectivePose, clip, options.fallbackLineKeys || [])
        if (line) this.say(line, options.bubbleMs ?? 4500)
      } else if (options.clearBubble) {
        this.say('', 0)
      }

      this._reportStatus(effectivePose, options.statusLabel)

      const finishToRest = () => {
        if (this.currentPose !== effectivePose || this.isDragging || this.isQuitting || effectivePose === 'bye') return
        const target = this.restPose()
        this._leaveCurrentIfNeeded(target, () => {
          if (this.isDragging || this.isQuitting) return
          this._setPoseInternal(target, { silent: true })
        })
      }

      this.player.play({
        clip,
        fps: spec.fps,
        frames: spec.frames,
        from: spec.from,
        to: spec.to,
        cycle: spec.cycle,
        loop: isLoop,
        audioOnceGapMs: AUDIO_ONCE_GAP_MS[effectivePose],
        reuseActive: Boolean(options.reuseActive),
        onComplete: isOnce && !hasTimedCycle ? finishToRest : null,
        onFallback: () => {
          if (effectivePose !== 'idle' && !this.isDragging && !this.isQuitting) {
            this.currentPose = 'idle'
            this.currentPoseSpec = this.getPoseSpec('idle')
            this._reportStatus('idle')
          }
        },
      })

      if (hasTimedCycle) {
        this.cycleMsTimer = setTimeout(() => {
          finishToRest()
        }, Number(spec.ms))
      }
    }

    transitionTo(poseName, options = {}) {
      if (this.isQuitting && poseName !== 'bye') return
      if (options.immediate) {
        this._setPoseInternal(poseName, options)
        return
      }
      this._leaveCurrentIfNeeded(poseName, () => {
        this._setPoseInternal(poseName, options)
      })
    }

    // ---- 导演剧情指令（主进程驱动） ----
    holdForScene(payload = {}) {
      if (this.isQuitting) return
      this.sceneHeld = true
      this.markActive()
      clearTimeout(this.idleTimer)
      this.idleTimer = null
      clearTimeout(this.cycleMsTimer)
      clearTimeout(this.thinkTimer)
      this.exiting = false
      if (payload.statusLabel) {
        this._reportStatus(this.currentPose, payload.statusLabel)
      }
    }

    releaseFromScene(payload = {}) {
      const wasHeld = this.sceneHeld
      this.sceneHeld = false
      this.scenePlayToken = null
      clearTimeout(this.cycleMsTimer)
      this.markActive()
      if (payload.resetFace !== false) {
        this.player.setMirror(false)
      }
      if (!this.isQuitting && !this.isDragging && !payload.keepCurrentPose) {
        this._setPoseInternal(this.restPose(), { silent: true })
      }
      if (wasHeld || !this.idleTimer) {
        this._scheduleIdle()
      }
    }

    setSceneFace(dir) {
      if (this.isQuitting) return
      this.player.setMirror(dir === 'right')
    }

    saySceneLine(payload = {}) {
      if (this.isQuitting) return
      const line = typeof payload.line === 'string' ? payload.line : ''
      const defaultMs = Math.round((Number(this.settings?.interactions?.bubbleDurationSec) || 3.0) * 1000)
      const bubbleMs = Number.isFinite(Number(payload.bubbleMs)) ? Number(payload.bubbleMs) : defaultMs
      if (line) {
        this.say(line, bubbleMs)
      }
    }

    playSceneDirective(payload = {}) {
      if (this.isQuitting) return
      clearTimeout(this.cycleMsTimer)
      this.exiting = false
      this.markActive()

      const token = payload.token || null
      this.scenePlayToken = token

      const defaultMs = Math.round((Number(this.settings?.interactions?.bubbleDurationSec) || 3.0) * 1000)
      const bubbleMs = Number.isFinite(Number(payload.bubbleMs)) ? Number(payload.bubbleMs) : defaultMs

      if (payload.line) {
        this.say(payload.line, bubbleMs)
      }

      const poseName = payload.pose || 'idle'
      const spec = payload.pose ? this.getPoseSpec(payload.pose) : null
      const clip = payload.clip || (spec ? pick(spec.clips) : null)

      if (!clip) {
        if (payload.waitEnd && token) {
          this.onSceneClipEnded({ token, clip: null, pose: poseName })
        }
        return
      }

      this.currentPose = poseName
      this.currentClip = clip
      this.currentPoseSpec = spec || { clips: [clip], once: true }
      this._reportStatus(poseName, payload.statusLabel || '互动演出中')

      const forceLoop = Boolean(payload.loop)
      const waitEnd = Boolean(payload.waitEnd)
      const hasTimedCycle = !forceLoop && Boolean(spec?.cycle) && Number.isFinite(Number(spec?.ms)) && Number(spec.ms) > 0
      const useCycle = forceLoop ? (spec?.cycle || null) : (waitEnd ? null : (spec?.cycle || null))
      const isLoop = forceLoop ? !useCycle : (!waitEnd && Boolean(spec?.loop) && !spec?.once && !useCycle)

      let endedReported = false
      const notifyEnded = () => {
        if (endedReported) return
        endedReported = true
        if (waitEnd && token && this.scenePlayToken === token) {
          this.onSceneClipEnded({ token, clip, pose: poseName })
        } else if (!forceLoop && this.sceneHeld && this.scenePlayToken === token && !this.isDragging && !this.isQuitting) {
          // 非等待型单次动作播完后保持待机姿态，继续等待导演下一步指令
          this._setPoseInternal('idle', { silent: true })
        }
      }

      this.player.play({
        clip,
        fps: spec?.fps,
        frames: spec?.frames,
        from: spec?.from,
        to: forceLoop ? spec?.to : (waitEnd ? spec?.to : spec?.to),
        cycle: useCycle,
        loop: isLoop,
        rate: Number(payload.rate) > 0 ? Number(payload.rate) : 1,
        onComplete: !isLoop && !useCycle ? notifyEnded : null,
        onFallback: notifyEnded,
      })

      if (hasTimedCycle && !waitEnd) {
        this.cycleMsTimer = setTimeout(notifyEnded, Number(spec.ms))
      }
    }

    // 走路结束：从迈步循环跳到“转回正面”那段播完，再告诉导演
    exitSceneWalk(payload = {}) {
      if (this.isQuitting) return
      const token = payload.token || null
      this.scenePlayToken = token
      clearTimeout(this.cycleMsTimer)
      const spec = this.currentPoseSpec
      const done = () => {
        this.exiting = false
        if (token && this.scenePlayToken === token) {
          this.onSceneClipEnded({ token, clip: this.currentClip, pose: this.currentPose })
        }
      }
      if (!spec?.exit || this.isDragging) {
        done()
        return
      }
      this.exiting = true
      const rate = Number(payload.rate) > 0 ? Number(payload.rate) : 1
      if (!this.player.playExit(spec.exit, spec, rate, done)) done()
    }

    // ---- 点击交互 ----
    handleClick() {
      if (this.isQuitting) return
      if (this.sceneHeld) {
        this.sceneHeld = false
        this.scenePlayToken = null
        this.player.setMirror(false)
        this._scheduleIdle()
      }
      this.markActive()
      playSquash(this.impactEl)

      // Claudia 偷吃被抓包彩蛋
      if (this.currentPose === 'snack' && this.getPoseSpec('snack_caught')) {
        this._setPoseInternal('snack_caught', { bubbleMs: 4500 })
        return
      }

      // 睡觉时点一下醒来
      if (this.currentPose === 'sleeping') {
        this.clickTracker.reset()
        const wakeLine = this.pickLineFor('wake', null, ['pat', 'idle'])
        if (this.currentPoseSpec?.exit) {
          this.say(wakeLine, 4500)
          this._leaveCurrentIfNeeded(
            'idle',
            () => {
              if (!this.isDragging && !this.isQuitting) {
                this._setPoseInternal(this.restPose(), { silent: true })
              }
            },
            WAKE_EXIT_RATE
          )
        } else if (this.getPoseSpec('wake')) {
          this._setPoseInternal('wake', { line: wakeLine, bubbleMs: 4500 })
        } else if (this.getPoseSpec('yawn') || this.getPoseSpec('stretch')) {
          const p = this.getPoseSpec('stretch') ? 'stretch' : 'yawn'
          this._setPoseInternal(p, { line: wakeLine, bubbleMs: 4500 })
        } else {
          this._setPoseInternal(this.restPose(), { line: wakeLine, bubbleMs: 4500 })
        }
        return
      }

      const res = this.clickTracker.register()
      if (res.kind === 'pout' && this.getPoseSpec('pout')) {
        this._setPoseInternal('pout', { bubbleMs: 4400 })
        this.onEvent({ type: 'pout' })
        return
      }

      const patSpec = this.getPoseSpec('pat')
      if (patSpec) {
        const candidates = patSpec.clips.length > 1 && this.lastPatClip
          ? patSpec.clips.filter(c => c !== this.lastPatClip)
          : patSpec.clips
        const clip = pick(candidates.length ? candidates : patSpec.clips)
        this.lastPatClip = clip
        this._setPoseInternal('pat', { clip, bubbleMs: 4200, fallbackLineKeys: ['idle'] })
      }
    }

    // ---- 拖拽交互 ----
    handleDragStart() {
      if (this.isQuitting) return
      if (this.sceneHeld) {
        this.sceneHeld = false
        this.scenePlayToken = null
        this.player.setMirror(false)
        this._scheduleIdle()
      }
      this.markActive()
      this.isDragging = true
      this.clickTracker.reset()
      clearTimeout(this.cycleMsTimer)
      this._setPoseInternal('drag', { bubbleMs: 2600 })
    }

    handleDragEnd() {
      if (!this.isDragging) return
      this.isDragging = false
      this.markActive()
      if (!this.isQuitting) {
        this._setPoseInternal(this.restPose(), { silent: true })
      }
    }

    // ---- 外部状态（Claude Code / agy 进程 / DeepSeek Harness） ----
    handleExternalState(payload) {
      if (!payload || this.isQuitting) return
      clearTimeout(this.thinkTimer)

      if (payload.source === 'claude-code' || payload.source === 'dsh') {
        const pose = payload.pose || 'idle'
        const ev = payload.event || ''
        if (pose === 'idle') {
          this.externalWorkPose = null
          if (!this.isDragging && !this.sceneHeld && this.currentPose !== 'sleeping') {
            this.transitionTo('idle', { silent: true, clearBubble: true })
          }
          return
        }

        this.markActive()
        if (ev === 'PostToolUse' || ev === 'SubagentStop') {
          if (pose === 'oops') {
            this.externalWorkPose = 'thinking'
            if (!this.isDragging && !this.sceneHeld) this.transitionTo('oops', { bubbleMs: 4200 })
          } else {
            this.externalWorkPose = 'thinking'
            this.thinkTimer = setTimeout(() => {
              if (this.externalWorkPose === 'thinking' && !this.isDragging && !this.sceneHeld) {
                this.transitionTo('thinking', { bubbleMs: 4000 })
              }
            }, POST_TOOL_TO_THINKING_MS)
          }
          return
        }

        if (ev === 'UserPromptSubmit' || ev === 'user/message' || pose === 'listening') {
          this.externalWorkPose = 'thinking'
          if (!this.isDragging && !this.sceneHeld) {
            this.transitionTo('listening', { bubbleMs: 3600 })
            this.thinkTimer = setTimeout(() => {
              if (this.externalWorkPose === 'thinking' && !this.isDragging && !this.sceneHeld) {
                this.transitionTo('thinking', { bubbleMs: 4000 })
              }
            }, LISTEN_TO_THINKING_MS)
          }
          return
        }

        if (pose === 'happy' || pose === 'proud' || pose === 'oops') {
          this.externalWorkPose = null
          if (!this.isDragging && !this.sceneHeld) {
            this.transitionTo(pose, { bubbleMs: 5200 })
          }
          return
        }

        // 持续工作状态（reading / writing / running / searching / delegating / asking / compact / thinking）
        const mapped = this.getPoseSpec(pose) ? pose : 'thinking'
        this.externalWorkPose = mapped
        if (!this.isDragging && !this.sceneHeld) {
          const spec = this.currentPoseSpec
          const alreadyLooping =
            this.currentPose === mapped && !this.exiting && spec && !spec.once && !spec.ms && (spec.loop || spec.cycle)
          if (alreadyLooping) {
            // 连续执行同类操作：动作接着循环，不从头重播（否则每条命令都会跳一下），只换台词
            const line = this.pickLineFor(mapped, this.currentClip)
            if (line) this.say(line, 4200)
          } else {
            this.transitionTo(mapped, { bubbleMs: 4200 })
          }
        }
        return
      }

      if (payload.source === 'gemini-work') {
        if (payload.running) {
          this.markActive()
          this.externalWorkPose = this.getPoseSpec('working') ? 'working' : 'thinking'
          if (!this.isDragging && !this.sceneHeld) {
            this.transitionTo(this.externalWorkPose, { bubbleMs: 4500 })
          }
        } else if (this.externalWorkPose) {
          this.externalWorkPose = null
          this.markActive()
          if (!this.isDragging && !this.sceneHeld) {
            this.transitionTo('happy', { bubbleMs: 5000 })
          }
        }
      }
    }

    // ---- 第三阶段：AI 聊天状态响应 ----
    handleChatState(payload) {
      if (!payload || typeof payload !== 'object' || this.isQuitting) return
      const st = payload.state
      this.markActive()

      if (st === 'thinking') {
        this.chatBusy = true
        clearTimeout(this.idleTimer)
        this.idleTimer = null
        if (!this.isDragging) {
          const thinkPose = this.getPoseSpec('thinking') ? 'thinking' : 'idle'
          this.transitionTo(thinkPose, {
            line: payload.text || '思考中……',
            bubbleMs: Number(payload.durationMs) || 93000,
            statusLabel: '聊天思考中',
          })
        }
        return
      }

      if (st === 'reply') {
        this.chatBusy = false
        this._scheduleIdle()
        const text = typeof payload.text === 'string' ? payload.text : ''
        const durationMs = Number(payload.durationMs) || 6000
        if (!this.isDragging) {
          if (this.externalWorkPose) {
            this.say(text, durationMs)
          } else {
            const replyPose = this.getPoseSpec('wave') ? 'wave' : this.getPoseSpec('pat') ? 'pat' : 'idle'
            this._setPoseInternal(replyPose, {
              line: text,
              bubbleMs: durationMs,
              statusLabel: '聊天回复中',
            })
          }
        }
        return
      }

      if (st === 'error') {
        this.chatBusy = false
        this._scheduleIdle()
        const text = typeof payload.text === 'string' ? payload.text : '好像没连上……'
        const durationMs = Number(payload.durationMs) || 5500
        if (!this.isDragging) {
          if (!this.externalWorkPose && this.getPoseSpec('oops')) {
            this._setPoseInternal('oops', { line: text, bubbleMs: durationMs })
          } else {
            this.say(text, durationMs)
          }
        }
        return
      }

      if (st === 'cancel') {
        this.chatBusy = false
        this._scheduleIdle()
        if (!this.isDragging) {
          this._setPoseInternal(this.restPose(), { silent: true, clearBubble: true })
        }
      }
    }

    // ---- 喝水 / 休息 / 专注提醒 ----
    handleReminder(payload) {
      if (!payload || typeof payload.text !== 'string' || this.isQuitting) return
      const bubbleMs = Number(payload.durationMs) || 9000
      this.markActive()
      // 正在干活、聊天或被拎着时只说话，不打断动作
      if (this.isDragging || this.externalWorkPose || this.chatBusy || this.sceneHeld) {
        this.say(payload.text, bubbleMs)
        return
      }
      const pose = (payload.poses || []).find(p => this.getPoseSpec(p)) || 'idle'
      this.transitionTo(pose, { line: payload.text, bubbleMs, statusLabel: '提醒你一下' })
    }

    // ---- 额度查询反馈 ----
    handleQuotaLoading() {
      if (this.isQuitting || this.isDragging) return
      this.markActive()
      const line = this.pickLineFor('usage_loading', null, ['thinking']) || '正在查询额度，稍等一下…'
      this.transitionTo('thinking', { line, bubbleMs: 12000 })
    }

    handleQuotaResult(result) {
      if (!result || this.isQuitting || this.isDragging) return
      // 后台自动刷新时不打断当前动作，只响应手动查询或 Claudia 明确查询
      if (result.manual === false) return

      this.markActive()
      if (!result.ok) {
        const msg = result.summary || this.pickLineFor('usage_error') || '没拿到额度信息呢…'
        this.transitionTo('surprised', { line: msg, bubbleMs: 6500 })
        return
      }

      let poseName = 'happy'
      let commentKey = 'happy'
      if (result.pose && this.getPoseSpec(result.pose)) {
        poseName = result.pose
        commentKey = result.pose
      } else {
        const ratio = Number.isFinite(result.minLeft) ? result.minLeft / 100 : null
        const tiers = Array.isArray(this.character.quotaTiers) ? this.character.quotaTiers : []
        const sorted = [...tiers].sort((a, b) => Number(b.min) - Number(a.min))
        let chosen = sorted[Math.floor(sorted.length / 2)] || null
        if (ratio !== null && sorted.length) {
          chosen = sorted.find(t => ratio >= Number(t.min)) || sorted[sorted.length - 1]
        }
        poseName = chosen?.pose && this.getPoseSpec(chosen.pose) ? chosen.pose : 'happy'
        commentKey = chosen?.sayKey || poseName
      }
      const comment = this.pickLineFor(commentKey)
      const text = comment ? `${result.summary}\n${comment}` : result.summary

      this.transitionTo(poseName, {
        line: text,
        bubbleMs: 8500,
        statusLabel: '查看额度中',
      })
    }

    // ---- 动作库即时点播 ----
    playClipDirect(clip) {
      if (!clip || this.isQuitting) return
      this.markActive()
      clearTimeout(this.cycleMsTimer)
      this.exiting = false
      this.currentPose = 'preview'
      this.currentClip = clip
      this.currentPoseSpec = { clips: [clip], once: true }

      const line = this.pickLineFor('preview', clip) || `正在展示：${clipBaseName(clip)}`
      this.say(line, 4500)
      this._reportStatus('preview', `播放：${clipBaseName(clip)}`)

      this.player.play({
        clip,
        loop: false,
        onComplete: () => {
          if (this.currentPose === 'preview' && !this.isDragging && !this.isQuitting) {
            this._setPoseInternal(this.restPose(), { silent: true })
          }
        },
        onFallback: () => {
          if (!this.isDragging && !this.isQuitting) {
            this._setPoseInternal(this.restPose(), { silent: true })
          }
        },
      })
    }

    handleFarewell() {
      this.isQuitting = true
      clearTimeout(this.idleTimer)
      clearTimeout(this.cycleMsTimer)
      clearTimeout(this.thinkTimer)
      const line = this.pickLineFor('bye', null, ['idle']) || '回头见～'
      this._setPoseInternal('bye', { line, bubbleMs: 2000 })
    }

    // ---- 时段与节日问候 ----
    _greetStorageKey() {
      return `pet3-greeted-${this.id}-v1`
    }

    _loadGreeted() {
      try {
        const arr = JSON.parse(localStorage.getItem(this._greetStorageKey()) || '[]')
        return Array.isArray(arr) ? arr : []
      } catch {
        return []
      }
    }

    _saveGreeted(key) {
      const list = this._loadGreeted().slice(-14)
      if (!list.includes(key)) list.push(key)
      try {
        localStorage.setItem(this._greetStorageKey(), JSON.stringify(list))
      } catch {
        // 忽略
      }
    }

    tryTimeGreeting(isStartup = false) {
      if (this.isDnd() || this.quiet || this.isDragging || this.isQuitting || this.externalWorkPose || this.sceneHeld || this.chatBusy) return false
      const now = new Date()
      const greeted = this._loadGreeted()

      // 优先检查今日节日（仅当角色具备该节日姿态时播放）
      const activeFestivals = getActiveFestivals(now)
      for (const fest of activeFestivals) {
        if (!this.getPoseSpec(fest.pose)) continue
        const festKey = `fest:${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}:${fest.id}`
        if (!greeted.includes(festKey)) {
          this._saveGreeted(festKey)
          this._setPoseInternal(fest.pose, { bubbleMs: 6200, fallbackLineKeys: ['idle'] })
          return true
        }
      }

      const slot = getTimeSlot(now)
      const key = `slot:${slotDayKey(now)}`
      const poseName = `greet_${slot}`
      if (!greeted.includes(key)) {
        this._saveGreeted(key)
        const line = this.pickLineFor(poseName, null, ['idle']) || this.character.greeting
        if (this.getPoseSpec(poseName)) {
          this._setPoseInternal(poseName, { line, bubbleMs: 5600 })
        } else {
          this.say(line, 5200)
        }
        return true
      }

      if (isStartup && this.character.greeting) {
        this.say(this.character.greeting, 4600)
        return true
      }
      return false
    }

    // ---- 待机随机动作 & 自动睡眠 ----
    _nextIdleDelayMs() {
      const baseSec = Math.max(40, Math.min(120, Number(this.charSettings.chatIntervalSec) || 65))
      const freq = Math.max(0.5, Math.min(2.0, this.interactionFreq || 1.0))
      const scaledSec = Math.max(20, baseSec / freq)
      const jitter = 0.78 + Math.random() * 0.44
      return Math.round(scaledSec * 1000 * jitter)
    }

    _scheduleIdle() {
      clearTimeout(this.idleTimer)
      if (this.isDnd() || this.isQuitting) return
      this.idleTimer = setTimeout(() => {
        this._runIdleTick()
        this._scheduleIdle()
      }, this._nextIdleDelayMs())
    }

    _sleepAfterMs() {
      const mins = Math.max(2, Math.min(60, Number(this.charSettings.sleepMinutes) || 10))
      return mins * 60 * 1000
    }

    _periodicCheck() {
      if (this.isDnd() || this.isDragging || this.isQuitting || this.externalWorkPose || this.sceneHeld || this.chatBusy) return
      const quietMs = Date.now() - this.lastActive
      if (this.currentPose === 'idle' && quietMs >= this._sleepAfterMs()) {
        this._enterSleep()
        return
      }
      if (this.currentPose === 'idle' && quietMs < this._sleepAfterMs()) {
        this.tryTimeGreeting(false)
      }
    }

    _enterSleep() {
      if (this.currentPose === 'sleeping' || this.isDragging || this.isQuitting || this.isDnd() || this.sceneHeld || this.chatBusy) return
      this.clickTracker.reset()
      if (this.getPoseSpec('sleeping')) {
        this._setPoseInternal('sleeping', { bubbleMs: 5000 })
        this.onEvent({ type: 'sleep' })
      }
    }

    _enabledClipsForPose(poseName) {
      const spec = this.getPoseSpec(poseName)
      if (!spec) return []
      return spec.clips.filter(c => !this.disabledClips.has(c))
    }

    _runIdleTick() {
      if (this.isDnd() || this.isDragging || this.isQuitting || this.externalWorkPose || this.sceneHeld || this.chatBusy) return
      if (this.currentPose !== 'idle') return

      const quietMs = Date.now() - this.lastActive
      if (quietMs >= this._sleepAfterMs()) {
        this._enterSleep()
        return
      }

      if (this.quiet) return

      const now = new Date()

      // 节日优先
      const activeFestivals = getActiveFestivals(now)
      if (activeFestivals.length && Math.random() < FESTIVAL_PRIORITY) {
        const festCandidates = activeFestivals
          .map(f => ({ pose: f.pose, clips: this._enabledClipsForPose(f.pose) }))
          .filter(x => x.clips.length && x.pose !== this.lastIdlePose)
        if (festCandidates.length) {
          const chosen = pick(festCandidates)
          this.lastIdlePose = chosen.pose
          this._setPoseInternal(chosen.pose, {
            clip: pick(chosen.clips),
            bubbleMs: 5600,
            fallbackLineKeys: ['idle'],
          })
          return
        }
      }

      // 从 idlePools 中先等概率挑一个池，再按权重挑一个动作，不连续重复
      const pools = this.character?.idlePools || {}
      const availablePools = []

      for (const [poolName, poseList] of Object.entries(pools)) {
        if (!Array.isArray(poseList)) continue
        const items = []
        for (const poseName of poseList) {
          const spec = this.getPoseSpec(poseName)
          if (!spec || !matchesWhen(spec.when, now)) continue
          const clips = this._enabledClipsForPose(poseName)
          if (!clips.length) continue
          items.push({
            poolName,
            poseName,
            clips,
            weight: Number(spec.weight) || 1,
          })
        }
        if (items.length) {
          availablePools.push({ poolName, items })
        }
      }

      if (!availablePools.length) return

      const chosenPool = pick(availablePools)
      let candidates = chosenPool.items
      if (candidates.length > 1 && this.lastIdlePose) {
        const fresh = candidates.filter(i => i.poseName !== this.lastIdlePose)
        if (fresh.length) candidates = fresh
      }

      const totalWeight = candidates.reduce((acc, i) => acc + i.weight, 0)
      let roll = Math.random() * totalWeight
      let pickedItem = candidates[candidates.length - 1]
      for (const item of candidates) {
        roll -= item.weight
        if (roll < 0) {
          pickedItem = item
          break
        }
      }

      this.lastIdlePose = pickedItem.poseName
      const clip = pick(pickedItem.clips)
      this._setPoseInternal(pickedItem.poseName, {
        clip,
        bubbleMs: 5200,
        fallbackLineKeys: [`pool_${pickedItem.poolName}`, 'idle'],
      })
    }
  }

  root.PetPoses = {
    PoseController,
    ClickTracker,
    playSquash,
    getActiveFestivals,
    getTimeSlot,
    POSE_LABELS,
  }
})(typeof window !== 'undefined' ? window : globalThis)
