'use strict'

const fs = require('fs')
const path = require('path')
const EventEmitter = require('events')
const { screen } = require('electron')
const { CHARACTER_IDS } = require('./settings')
const { FESTIVALS, getActiveFestivals, getTodayDateKey } = require('./festivals')

const PROJECT_ROOT = path.resolve(__dirname, '..')
const SCENES_PATH = path.join(PROJECT_ROOT, 'characters', 'scenes.json')
const DIALOGUES_PATH = path.join(PROJECT_ROOT, 'characters', 'dialogues.json')

const WALK_FPS_MS = 16
const CLIP_END_SAFETY_MS = 18000
const MAX_HISTORY_ITEMS = 10
const QUOTA_COOLDOWN_MS = 3 * 3600 * 1000
const FESTIVAL_SECOND_GAP_MS = 45 * 60 * 1000
// 自己溜达：每档的触发间隔（秒，随机取区间内的值）；0 档关闭
const WANDER_DELAY_SEC = { 1: [100, 200], 2: [40, 90], 3: [15, 40] }

function pick(arr) {
  if (!Array.isArray(arr) || !arr.length) return null
  return arr[Math.floor(Math.random() * arr.length)]
}

function shuffle(arr) {
  const out = [...arr]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}


class Director extends EventEmitter {
  constructor(settingsStore, stageManager, sourcesManager) {
    super()
    this.settingsStore = settingsStore
    this.stageManager = stageManager
    this.sourcesManager = sourcesManager

    this.scenes = []
    this.sceneMap = new Map()
    this.dialogues = { callNames: {}, lines: {} }

    this.started = false
    this.autoDnd = false
    this.quiet = false
    this.chatBusyChecker = null
    this.activeRun = null
    this.runSeq = 0
    this.tokenSeq = 0
    this.history = []

    this.lastMeetVariantId = null
    this.lastLineByKey = new Map()

    // 派活小剧场长驻会话（agy 运行期间）
    this.delegateActive = false
    this.delegateBanterTimer = null

    // 定时器与冷却记录
    this.meetTimer = null
    this.wanderTimer = null
    this.festivalStartupTimer = null
    this.festivalIdleInterval = null
    this.festivalState = { dateKey: '', count: 0, lastAt: 0 }
    this.quotaCooldowns = new Map()
    this.sleepTimers = new Map()

    this._loadData()
  }

  _loadData() {
    try {
      const parsed = JSON.parse(fs.readFileSync(SCENES_PATH, 'utf8'))
      this.scenes = Array.isArray(parsed?.scenes) ? parsed.scenes : []
      this.sceneMap.clear()
      for (const sc of this.scenes) {
        if (sc && sc.id) this.sceneMap.set(sc.id, sc)
      }
    } catch (err) {
      console.error('[pet3:director] 读取 scenes.json 失败:', err.message)
      this.scenes = []
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(DIALOGUES_PATH, 'utf8'))
      this.dialogues = {
        callNames: parsed?.callNames && typeof parsed.callNames === 'object' ? parsed.callNames : {},
        lines: parsed?.lines && typeof parsed.lines === 'object' ? parsed.lines : {},
      }
    } catch (err) {
      console.error('[pet3:director] 读取 dialogues.json 失败:', err.message)
      this.dialogues = { callNames: {}, lines: {} }
    }
  }

  getSceneCatalog() {
    return this.scenes.map(sc => ({
      id: sc.id,
      name: sc.name,
      settingKey: sc.settingKey,
      description: sc.description || '',
      trigger: sc.trigger || 'event',
    }))
  }

  getHistory() {
    return [...this.history]
  }

  isValidSceneId(sceneId) {
    return typeof sceneId === 'string' && this.sceneMap.has(sceneId)
  }

  start() {
    if (this.started) return
    this.started = true
    this._scheduleNextMeet()
    this._scheduleNextWander()

    // 节日同框：启动后 10 秒检查一次
    this.festivalStartupTimer = setTimeout(() => {
      if (this.started) this._tryAutoFestival(true)
    }, 10000)

    // 节日同框：之后定期检测“当日首次空闲”（最多 2 次/天）
    this.festivalIdleInterval = setInterval(() => {
      if (this.started) this._tryAutoFestival(false)
    }, 60000)
  }

  stop() {
    this.started = false
    clearTimeout(this.meetTimer)
    clearTimeout(this.wanderTimer)
    clearTimeout(this.festivalStartupTimer)
    clearInterval(this.festivalIdleInterval)
    clearTimeout(this.delegateBanterTimer)
    for (const t of this.sleepTimers.values()) clearTimeout(t)
    this.sleepTimers.clear()
    this.cancelActiveScene({ reason: 'stop' })
  }

  setAutoDnd(enabled) {
    const next = Boolean(enabled)
    if (next === this.autoDnd) return
    this.autoDnd = next
    if (this.autoDnd) {
      this.cancelActiveScene({ reason: 'auto-dnd' })
      this._stopDelegateBanter()
    }
  }

  // 专注计时期间：不自动溜达、偶遇或演小剧场（手动点「演一段」仍然可以）
  setQuiet(enabled) {
    this.quiet = Boolean(enabled)
  }

  // 能不能让她来提醒：'free' 闲着，'busy' 在干活（只能插句话），'no' 正在演戏或被拎着
  getReminderReadiness(id) {
    if (!this._isVisible(id) || this.stageManager.dragStates.has(id)) return 'no'
    if (this.activeRun?.cast.has(id) || this.chatBusyChecker?.(id)) return 'no'
    return this._isBusyExternal(id) ? 'busy' : 'free'
  }

  setChatBusyChecker(fn) {
    this.chatBusyChecker = typeof fn === 'function' ? fn : null
  }

  _isDnd() {
    return Boolean(this._getSettings().general?.dnd) || Boolean(this.autoDnd)
  }

  onSettingsChanged(nextSettings, prevSettings) {
    if (!nextSettings) return
    if (nextSettings.general?.dnd || this.autoDnd) {
      this.cancelActiveScene({ reason: this.autoDnd ? 'auto-dnd' : 'dnd' })
      this._stopDelegateBanter()
      return
    }

    // 若剧情正在进行且某参演角色被隐藏，立即中止
    if (this.activeRun) {
      for (const id of this.activeRun.cast) {
        if (!nextSettings.characters?.[id]?.visible) {
          this.cancelActiveScene({ reason: 'hidden' })
          break
        }
      }
    }

    const prevFreq = prevSettings?.interactions?.frequency
    const nextFreq = nextSettings.interactions?.frequency
    const prevWalk = prevSettings?.interactions?.walkAndMeet
    const nextWalk = nextSettings.interactions?.walkAndMeet
    if (prevFreq !== nextFreq || prevWalk !== nextWalk) {
      this._scheduleNextMeet()
    }
    if (prevSettings?.interactions?.wanderLevel !== nextSettings.interactions?.wanderLevel) {
      this._scheduleNextWander()
    }
  }

  _getSettings() {
    return this.settingsStore.get()
  }

  _isSceneEnabled(scene) {
    const settings = this._getSettings()
    if (settings.general?.dnd || this.autoDnd) return false
    if (!scene?.settingKey) return true
    return Boolean(settings.interactions?.[scene.settingKey])
  }

  _bubbleMs() {
    const sec = Number(this._getSettings()?.interactions?.bubbleDurationSec) || 3.0
    return Math.round(Math.max(1.5, Math.min(6.0, sec)) * 1000)
  }

  _walkPace() {
    const pct = Number(this._getSettings()?.interactions?.walkPace) || 100
    return Math.max(0.5, Math.min(1.5, pct / 100))
  }

  _isVisible(id) {
    return this.stageManager.isPetVisible(id)
  }

  _isBusyExternal(id) {
    return this.sourcesManager.isCharacterBusyExternal(id) || Boolean(this.chatBusyChecker?.(id))
  }

  _isIdleForScene(id, { allowBusyExternal = false } = {}) {
    if (!this._isVisible(id)) return false
    if (!allowBusyExternal && this._isBusyExternal(id)) return false
    if (this.stageManager.dragStates.has(id)) return false
    const st = this.stageManager.getPetStatuses()?.[id]
    const pose = st?.pose || 'idle'
    if (pose === 'sleeping' || pose === 'drag' || pose === 'bye') return false
    return true
  }

  _getVisibleCharacters() {
    return CHARACTER_IDS.filter(id => this._isVisible(id))
  }

  _getIdleCharacters(exclude = []) {
    const exSet = new Set(exclude)
    return CHARACTER_IDS.filter(id => !exSet.has(id) && this._isIdleForScene(id))
  }

  _recordHistory(scene, castIds, { manual = false, variantName = '' } = {}) {
    const settings = this._getSettings()
    const cast = Array.from(new Set(castIds)).map(id => ({
      id,
      name: settings.characters?.[id]?.name || id,
    }))
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      time: Date.now(),
      sceneId: scene.id,
      sceneName: variantName ? `${scene.name} · ${variantName}` : scene.name,
      cast,
      manual: Boolean(manual),
    }
    this.history.unshift(entry)
    if (this.history.length > MAX_HISTORY_ITEMS) {
      this.history.length = MAX_HISTORY_ITEMS
    }
    this.emit('history-changed', this.getHistory())
  }

  // ---- 来自渲染进程的事件回报 ----
  handleClipEnded(charId, payload) {
    if (!this.activeRun || !payload) return
    const token = payload.token
    if (!token) return
    const waiter = this.activeRun.clipWaiters.get(token)
    if (waiter && waiter.charId === charId) {
      this.activeRun.clipWaiters.delete(token)
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
  }

  handlePetEvent(charId, payload) {
    if (!charId || !payload || typeof payload !== 'object') return
    const type = payload.type
    if (type === 'click' || type === 'drag') {
      // 用户点击或拖拽任一参演角色 -> 立即打断剧情
      const pendingSleep = this.sleepTimers.get(charId)
      if (pendingSleep) {
        clearTimeout(pendingSleep)
        this.sleepTimers.delete(charId)
      }
      if (this.activeRun && this.activeRun.cast.has(charId)) {
        this.cancelActiveScene({ reason: type, interruptedBy: charId })
      }
      return
    }

    if (type === 'pout') {
      this._onPetPout(charId)
      return
    }

    if (type === 'sleep') {
      this._onPetSleep(charId)
    }
  }

  // ---- 外部状态源事件触发 ----
  handleGeminiProcess(running) {
    const scene = this.sceneMap.get('delegate_theater')
    if (!scene) return

    if (running) {
      if (!this._isSceneEnabled(scene)) return
      if (!this._isVisible('claudia') || !this._isVisible('gemini')) return
      this.delegateActive = true
      this._startDelegateStartPhase(scene)
    } else if (this.delegateActive) {
      this.delegateActive = false
      this._stopDelegateBanter()
      if (!this._isSceneEnabled(scene)) return
      if (!this._isVisible('claudia') || !this._isVisible('gemini')) return
      this._startDelegateEndPhase(scene)
    }
  }

  handleQuotaUpdate(charId, { isLow = false } = {}) {
    if (!isLow) return
    const scene = this.sceneMap.get('quota_link')
    if (!scene || !this._isSceneEnabled(scene)) return
    if (this.activeRun || this.quiet) return

    const now = Date.now()
    const cooldownMs = (Number(scene.cooldownHours) || 3) * 3600 * 1000
    const last = this.quotaCooldowns.get(charId) || 0
    if (now - last < cooldownMs) return

    if (!this._isVisible(charId) || this._isBusyExternal(charId)) return
    const reactors = this._getIdleCharacters([charId])
    if (!reactors.length) return

    this.quotaCooldowns.set(charId, now)
    const reactor = pick(reactors)
    this._runDeclarativeScene(scene, scene.steps, { $target: charId, $reactor: reactor }, {
      cast: [charId, reactor],
      manual: false,
    })
  }

  // ---- 内部自动触发逻辑 ----
  _startDelegateStartPhase(scene) {
    if (this.activeRun) {
      this.cancelActiveScene({ reason: 'preempt-delegate' })
    }
    const cast = ['claudia', 'gemini']
    if (this._isIdleForScene('fish')) cast.push('fish')
    this._runDeclarativeScene(scene, scene.phases.start, {}, {
      cast,
      manual: false,
      allowBusySet: new Set(['claudia', 'gemini']),
      onFinish: () => {
        if (this.delegateActive && this.sourcesManager.agy.running) {
          this._startDelegateBanter(scene)
        }
      },
    })
  }

  _startDelegateEndPhase(scene) {
    if (this.activeRun) {
      this.cancelActiveScene({ reason: 'preempt-delegate-end' })
    }
    this._runDeclarativeScene(scene, scene.phases.end, {}, {
      cast: ['gemini', 'claudia'],
      manual: false,
      allowBusySet: new Set(['claudia']),
    })
  }

  _startDelegateBanter(scene) {
    this._stopDelegateBanter()
    const cfg = scene?.workBanter
    if (!cfg) return
    const scheduleNext = () => {
      const minMs = (Number(cfg.minSec) || 25) * 1000
      const maxMs = (Number(cfg.maxSec) || 45) * 1000
      const delay = minMs + Math.random() * Math.max(1000, maxMs - minMs)
      this.delegateBanterTimer = setTimeout(() => {
        if (!this.started || !this.delegateActive || !this.sourcesManager.agy.running) return
        if (!this._isSceneEnabled(scene) || !this._isVisible(cfg.who)) return
        if (!this.activeRun) {
          const line = this._resolveDialogue(cfg.line, cfg.who, 'claudia')
          if (line) {
            this.stageManager.sendToPet(cfg.who, 'scene:say', {
              line,
              bubbleMs: this._bubbleMs(),
            })
          }
        }
        scheduleNext()
      }, delay)
    }
    scheduleNext()
  }

  _stopDelegateBanter() {
    clearTimeout(this.delegateBanterTimer)
    this.delegateBanterTimer = null
  }

  _scheduleNextMeet() {
    clearTimeout(this.meetTimer)
    if (!this.started) return
    const scene = this.sceneMap.get('walk_and_meet')
    if (!scene) return

    const settings = this._getSettings()
    const freq = Math.max(0.5, Math.min(2.0, Number(settings.interactions?.frequency) || 1.0))
    const baseMin = Number(scene.baseMinMin) || 4
    const baseMax = Number(scene.baseMaxMin) || 8
    const baseMinutes = baseMin + Math.random() * (baseMax - baseMin)
    const delayMs = Math.max(60 * 1000, Math.round((baseMinutes * 60 * 1000) / freq))

    this.meetTimer = setTimeout(() => {
      if (!this.started) return
      this._tryAutoWalkAndMeet()
      this._scheduleNextMeet()
    }, delayMs)
  }

  _wanderLevel() {
    const lv = Number(this._getSettings()?.interactions?.wanderLevel)
    return Number.isFinite(lv) ? Math.max(0, Math.min(3, Math.round(lv))) : 2
  }

  _scheduleNextWander() {
    clearTimeout(this.wanderTimer)
    this.wanderTimer = null
    if (!this.started) return
    const range = WANDER_DELAY_SEC[this._wanderLevel()]
    if (!range) return
    const delayMs = Math.round((range[0] + Math.random() * (range[1] - range[0])) * 1000)
    this.wanderTimer = setTimeout(() => {
      if (!this.started) return
      this._tryAutoWander()
      this._scheduleNextWander()
    }, delayMs)
  }

  _tryAutoWander() {
    if (this._isDnd() || this.quiet || this.activeRun) return
    const candidates = this._getIdleCharacters().filter(id => {
      const pose = this.stageManager.getPetStatuses()?.[id]?.pose || 'idle'
      return pose === 'idle'
    })
    if (!candidates.length) return
    return this.startWander(pick(candidates))
  }

  // 单个角色在桌面上随意走一小段（不记入剧情历史）
  startWander(charId, { destX: forcedDestX = null, poses = null } = {}) {
    if (this.activeRun || !this._isIdleForScene(charId)) return { ok: false, reason: '角色正忙' }
    const win = this.stageManager.getPetWindow(charId)
    if (!win || win.isDestroyed()) return { ok: false, reason: '角色不可见' }

    const wb = win.getBounds()
    const wa = (screen.getDisplayMatching(wb) || screen.getPrimaryDisplay()).workArea
    const minX = wa.x
    const maxX = Math.max(wa.x, wa.x + wa.width - wb.width)
    // 其他可见角色的位置：终点不要和她们叠在一起（路上可以从旁边经过）
    const others = this._getVisibleCharacters()
      .filter(id => id !== charId)
      .map(id => this.stageManager.getPetWindow(id))
      .filter(w => w && !w.isDestroyed())
      .map(w => w.getBounds().x)
    const minGap = Math.round(wb.width * 0.7)
    const walkPose = this._pickWalkPose(charId, poses || ['walk_crab', 'walk_float'])
    const { speed } = this._walkGait(charId, walkPose)
    const maxStep = Math.round(Math.max(80, Math.min(wb.width * 2.5, speed * 9)))
    const minStep = Math.round(Math.min(Math.max(60, wb.width * 0.4), maxStep * 0.5, speed * 3) || 60)
    const candidates = []
    for (let x = minX; x <= maxX; x += 20) {
      const d = Math.abs(x - wb.x)
      if (d < minStep || d > maxStep) continue
      if (others.some(ox => Math.abs(x - ox) < minGap)) continue
      candidates.push(x)
    }
    const destX = Number.isFinite(forcedDestX)
      ? Math.max(minX, Math.min(maxX, Math.round(forcedDestX)))
      : candidates.length ? pick(candidates) : null
    if (destX === null) return { ok: false, reason: '没有空间' }

    const run = {
      runId: ++this.runSeq,
      sceneId: 'wander',
      sceneName: '溜达',
      cast: new Set([charId]),
      held: new Set([charId]),
      bindings: {},
      festival: null,
      cancelled: false,
      timers: new Set(),
      walkIntervals: new Set(),
      clipWaiters: new Map(),
      walkingCharId: null,
    }
    this.activeRun = run
    this.stageManager.sendToPet(charId, 'scene:hold', { sceneId: 'wander', statusLabel: '溜达中' })

    this._walkToX(run, charId, destX, { preferPoses: walkPose ? [walkPose] : null })
      .catch(err => console.error('[pet3:director] 溜达异常:', err.message))
      .finally(() => {
        if (this.activeRun === run && !run.cancelled) {
          this.activeRun = null
          for (const iv of run.walkIntervals) clearInterval(iv)
          this.stageManager.sendToPet(charId, 'scene:release', {
            keepCurrentPose: false,
            resetFace: true,
            reason: 'complete',
          })
        }
      })
    return { ok: true }
  }

  _tryAutoWalkAndMeet() {
    const scene = this.sceneMap.get('walk_and_meet')
    if (!scene || !this._isSceneEnabled(scene) || this.quiet || this.activeRun) return

    const idleChars = this._getIdleCharacters()
    if (idleChars.length < 2) return

    const pair = shuffle(idleChars).slice(0, 2)
    this._runWalkAndMeetPair(scene, pair[0], pair[1], false)
  }

  _pickMeetVariant(scene, actorA, actorB) {
    const variants = Array.isArray(scene.variants) ? scene.variants : []
    const eligible = variants.filter(v => {
      if (v.requirePoses) {
        for (const [role, poseList] of Object.entries(v.requirePoses)) {
          const cid = role === '$actorA' ? actorA : role === '$actorB' ? actorB : role
          if (!poseList.some(p => this.stageManager.hasPose(cid, p))) return false
        }
      }
      if (v.requirePools) {
        for (const [role, poolName] of Object.entries(v.requirePools)) {
          const cid = role === '$actorA' ? actorA : role === '$actorB' ? actorB : role
          if (!this.stageManager.getPoolPoses(cid, poolName).length) return false
        }
      }
      return true
    })

    if (!eligible.length) return variants[0] || null
    const fresh = eligible.length > 1 && this.lastMeetVariantId
      ? eligible.filter(v => v.id !== this.lastMeetVariantId)
      : eligible
    const chosen = pick(fresh.length ? fresh : eligible)
    this.lastMeetVariantId = chosen?.id || null
    return chosen
  }

  _runWalkAndMeetPair(scene, actorA, actorB, manual = false) {
    const variant = this._pickMeetVariant(scene, actorA, actorB)
    if (!variant) return { ok: false, reason: '没有可用的偶遇剧本' }
    this._runDeclarativeScene(scene, variant.steps, { $actorA: actorA, $actorB: actorB }, {
      cast: [actorA, actorB],
      manual,
      variantName: variant.name,
    })
    return { ok: true, sceneId: scene.id, sceneName: `${scene.name} · ${variant.name}` }
  }

  _onPetPout(targetId) {
    const scene = this.sceneMap.get('poke_tease')
    if (!scene || !this._isSceneEnabled(scene) || this.activeRun) return
    const chance = Number(scene.chance) || 0.6
    if (Math.random() > chance) return

    const reactors = this._getIdleCharacters([targetId])
    if (!reactors.length) return
    const reactor = pick(reactors)

    // 仅 hold 吐槽者，不打断被戳生气角色自己的 pout 动作
    this._runDeclarativeScene(scene, scene.steps, { $target: targetId, $reactor: reactor }, {
      cast: [reactor],
      historyCast: [targetId, reactor],
      manual: false,
    })
  }

  _onPetSleep(sleeperId) {
    const scene = this.sceneMap.get('sleep_contagion')
    if (!scene || !this._isSceneEnabled(scene)) return

    const chance = Number(scene.chance) || 0.5
    const minMs = (Number(scene.delayMinSec) || 60) * 1000
    const maxMs = (Number(scene.delayMaxSec) || 180) * 1000

    for (const cid of CHARACTER_IDS) {
      if (cid === sleeperId) continue
      if (!this._isIdleForScene(cid)) continue
      if (this.sleepTimers.has(cid)) continue
      if (Math.random() > chance) continue

      const delay = minMs + Math.random() * Math.max(1000, maxMs - minMs)
      const timer = setTimeout(() => {
        this.sleepTimers.delete(cid)
        if (!this.started || this.activeRun || !this._isSceneEnabled(scene)) return
        // 确认原睡着角色仍在睡、目标角色仍可见且空闲
        const sleeperStatus = this.stageManager.getPetStatuses()?.[sleeperId]
        if (sleeperStatus?.pose !== 'sleeping') return
        if (!this._isIdleForScene(cid)) return

        this._runDeclarativeScene(scene, scene.steps, { $target: sleeperId, $reactor: cid }, {
          cast: [cid],
          historyCast: [sleeperId, cid],
          manual: false,
        })
      }, delay)
      this.sleepTimers.set(cid, timer)
    }
  }

  _tryAutoFestival(isStartup = false) {
    const scene = this.sceneMap.get('festival_together')
    if (!scene || !this._isSceneEnabled(scene) || this.quiet || this.activeRun) return

    const activeFests = getActiveFestivals(new Date())
    if (!activeFests.length) return

    const todayKey = getTodayDateKey(new Date())
    if (this.festivalState.dateKey !== todayKey) {
      this.festivalState = { dateKey: todayKey, count: 0, lastAt: 0 }
    }

    const maxPerDay = Number(scene.maxPerDay) || 2
    if (this.festivalState.count >= maxPerDay) return
    if (!isStartup && this.festivalState.count >= 1 && Date.now() - this.festivalState.lastAt < FESTIVAL_SECOND_GAP_MS) {
      return
    }

    const visibleIdle = this._getIdleCharacters()
    if (!visibleIdle.length) return

    const fest = activeFests[0]
    this.festivalState.count += 1
    this.festivalState.lastAt = Date.now()

    this._runDeclarativeScene(scene, scene.steps, {}, {
      cast: visibleIdle,
      festival: fest,
      variantName: fest.name,
      manual: false,
    })
  }

  // ---- 控制面板「立即上演」入口 ----
  runSceneManual(sceneId) {
    if (!this.isValidSceneId(sceneId)) {
      return { ok: false, reason: '未知的剧情 ID' }
    }
    const settings = this._getSettings()
    if (settings.general?.dnd) {
      return { ok: false, reason: '当前处于勿扰模式，请先退出勿扰' }
    }
    if (this.autoDnd) {
      return { ok: false, reason: '当前检测到全屏应用，已自动勿扰隐藏' }
    }

    const scene = this.sceneMap.get(sceneId)
    if (this.activeRun) {
      this.cancelActiveScene({ reason: 'manual-override' })
    }

    const visible = this._getVisibleCharacters()
    if (!visible.length) {
      return { ok: false, reason: '没有可见的角色' }
    }

    if (sceneId === 'delegate_theater') {
      if (!this._isVisible('claudia') || !this._isVisible('gemini')) {
        return { ok: false, reason: '需要 Claudia 与吉米乃同时可见' }
      }
      const cast = ['claudia', 'gemini']
      if (this._isVisible('fish')) cast.push('fish')
      this._runDeclarativeScene(scene, scene.phases.demo, {}, {
        cast,
        manual: true,
        allowBusySet: new Set(['claudia']),
      })
      return { ok: true, sceneId, sceneName: scene.name }
    }

    if (sceneId === 'walk_and_meet') {
      if (visible.length < 2) {
        return { ok: false, reason: '需要至少两位角色可见' }
      }
      const idleFirst = this._getIdleCharacters()
      const pool = idleFirst.length >= 2 ? idleFirst : visible
      const pair = shuffle(pool).slice(0, 2)
      return this._runWalkAndMeetPair(scene, pair[0], pair[1], true)
    }

    if (sceneId === 'poke_tease') {
      if (visible.length < 2) {
        return { ok: false, reason: '需要至少两位角色可见' }
      }
      const pair = shuffle(visible).slice(0, 2)
      this._runDeclarativeScene(scene, scene.demoSteps || scene.steps, { $target: pair[0], $reactor: pair[1] }, {
        cast: pair,
        manual: true,
      })
      return { ok: true, sceneId, sceneName: scene.name }
    }

    if (sceneId === 'festival_together') {
      const activeFests = getActiveFestivals(new Date())
      const fest = activeFests[0] || pick(FESTIVALS)
      this._runDeclarativeScene(scene, scene.steps, {}, {
        cast: visible,
        festival: fest,
        variantName: fest.name,
        manual: true,
      })
      return { ok: true, sceneId, sceneName: `${scene.name} · ${fest.name}` }
    }

    if (sceneId === 'quota_link') {
      if (visible.length < 2) {
        return { ok: false, reason: '需要至少两位角色可见' }
      }
      // 优先挑选真的低额度的角色，否则随机
      const snap = this.sourcesManager.getSnapshot()
      let lowTarget = null
      if (this._isVisible('fish') && snap.fish?.balance?.ok && snap.fish.balance.low) lowTarget = 'fish'
      else if (this._isVisible('claudia') && snap.claudia?.quota?.low) lowTarget = 'claudia'
      else if (this._isVisible('gemini') && Number.isFinite(snap.gemini?.usage?.minLeft) && snap.gemini.usage.minLeft < 20) {
        lowTarget = 'gemini'
      }
      const target = lowTarget || pick(visible)
      const reactor = pick(visible.filter(id => id !== target))
      this._runDeclarativeScene(scene, scene.steps, { $target: target, $reactor: reactor }, {
        cast: [target, reactor],
        manual: true,
      })
      return { ok: true, sceneId, sceneName: scene.name }
    }

    if (sceneId === 'sleep_contagion') {
      if (visible.length < 2) {
        return { ok: false, reason: '需要至少两位角色可见' }
      }
      const pair = shuffle(visible).slice(0, 2)
      this._runDeclarativeScene(scene, scene.demoSteps || scene.steps, { $target: pair[0], $reactor: pair[1] }, {
        cast: pair,
        manual: true,
      })
      return { ok: true, sceneId, sceneName: scene.name }
    }

    return { ok: false, reason: '暂不支持手动触发该剧情' }
  }

  // ---- 剧情执行引擎 ----
  cancelActiveScene({ reason = 'cancel', interruptedBy = null } = {}) {
    const run = this.activeRun
    if (!run) return
    this.activeRun = null
    run.cancelled = true

    for (const t of run.timers) clearTimeout(t)
    run.timers.clear()
    for (const iv of run.walkIntervals) clearInterval(iv)
    run.walkIntervals.clear()
    for (const waiter of run.clipWaiters.values()) {
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
    run.clipWaiters.clear()

    // 若被打断时正在走路，保存当前位置（非被拖拽角色）
    if (run.walkingCharId && run.walkingCharId !== interruptedBy) {
      this.stageManager.saveWindowPosition(run.walkingCharId)
    }

    for (const id of run.held) {
      this.stageManager.sendToPet(id, 'scene:release', {
        keepCurrentPose: id === interruptedBy,
        resetFace: true,
        reason,
      })
    }
  }

  _runDeclarativeScene(scene, steps, bindings = {}, options = {}) {
    if (!Array.isArray(steps) || !steps.length) return
    const castList = Array.isArray(options.cast) ? options.cast : []
    const allowBusySet = options.allowBusySet || new Set()

    const run = {
      runId: ++this.runSeq,
      sceneId: scene.id,
      sceneName: scene.name,
      cast: new Set(castList),
      held: new Set(),
      bindings,
      festival: options.festival || null,
      cancelled: false,
      timers: new Set(),
      walkIntervals: new Set(),
      clipWaiters: new Map(),
      walkingCharId: null,
    }
    this.activeRun = run

    this._recordHistory(scene, options.historyCast || castList, {
      manual: Boolean(options.manual),
      variantName: options.variantName || '',
    })

    // Hold 参演角色（但在外部工作且允许只说话的角色不 hold）
    for (const id of castList) {
      if (!this._isVisible(id)) continue
      if (allowBusySet.has(id) && this._isBusyExternal(id)) continue
      run.held.add(id)
      this.stageManager.sendToPet(id, 'scene:hold', {
        sceneId: scene.id,
        statusLabel: scene.name,
      })
    }

    this._executeSteps(run, steps)
      .catch(err => {
        console.error('[pet3:director] 剧情执行异常:', err.message)
      })
      .finally(() => {
        if (this.activeRun === run && !run.cancelled) {
          this.activeRun = null
          for (const t of run.timers) clearTimeout(t)
          for (const iv of run.walkIntervals) clearInterval(iv)
          for (const id of run.held) {
            this.stageManager.sendToPet(id, 'scene:release', {
              keepCurrentPose: false,
              resetFace: true,
              reason: 'complete',
            })
          }
          if (typeof options.onFinish === 'function') {
            try {
              options.onFinish()
            } catch {
              // 忽略
            }
          }
        }
      })
  }

  _resolveActorRef(ref, run) {
    if (!ref) return []
    if (ref === '$allVisible') {
      return Array.from(run.cast).filter(id => this._isVisible(id))
    }
    if (ref.startsWith('$')) {
      const bound = run.bindings[ref]
      return bound ? [bound] : []
    }
    return CHARACTER_IDS.includes(ref) ? [ref] : []
  }

  _findPartnerFor(speakerId, run) {
    for (const id of run.cast) {
      if (id !== speakerId) return id
    }
    for (const val of Object.values(run.bindings || {})) {
      if (val && val !== speakerId) return val
    }
    return null
  }

  _resolveDialogue(spec, speakerId, otherId, run) {
    if (!spec || typeof spec !== 'string') return ''
    if (!spec.startsWith('@dlg:')) return spec

    const key = spec.slice(5)
    let pool = null

    if (key === 'festival') {
      const festId = run?.festival?.id || 'default'
      const festBlock = this.dialogues.lines?.festival || {}
      pool = festBlock[festId]?.[speakerId] || festBlock.default?.[speakerId] || []
    } else {
      const group = this.dialogues.lines?.[key]
      if (group && typeof group === 'object') {
        pool = group[speakerId] || group.default || []
      }
    }

    if (!Array.isArray(pool) || !pool.length) return ''

    const cacheKey = `${key}:${speakerId}`
    const prev = this.lastLineByKey.get(cacheKey)
    const candidates = pool.length > 1 && prev ? pool.filter(l => l !== prev) : pool
    const rawLine = pick(candidates.length ? candidates : pool) || ''
    this.lastLineByKey.set(cacheKey, rawLine)

    if (!rawLine.includes('{other}')) return rawLine
    const settings = this._getSettings()
    const callName =
      (otherId && this.dialogues.callNames?.[speakerId]?.[otherId]) ||
      (otherId && settings.characters?.[otherId]?.name) ||
      '大家'
    return rawLine.replace(/\{other\}/g, callName)
  }

  _resolvePose(charId, poseSpec, fallbackPose, run) {
    if (!poseSpec) return null

    if (poseSpec.startsWith('@pool:')) {
      const poolName = poseSpec.slice(6)
      const poolPoses = this.stageManager.getPoolPoses(charId, poolName)
      if (poolPoses.length) return pick(poolPoses)
      if (poolName === 'food') {
        for (const alt of ['greet_noon', 'token', 'pat']) {
          if (this.stageManager.hasPose(charId, alt)) return alt
        }
      }
      if (poolName === 'talent') {
        for (const alt of ['happy', 'pat']) {
          if (this.stageManager.hasPose(charId, alt)) return alt
        }
      }
      return fallbackPose && this.stageManager.hasPose(charId, fallbackPose) ? fallbackPose : 'happy'
    }

    if (poseSpec === '@festival') {
      const festPose = run?.festival?.pose
      if (festPose && this.stageManager.hasPose(charId, festPose)) return festPose
      return fallbackPose && this.stageManager.hasPose(charId, fallbackPose) ? fallbackPose : 'happy'
    }

    if (poseSpec === '@quotaLow') {
      if (charId === 'fish') {
        const tierPose = this.sourcesManager.fishSource?.balance?.tierPose
        if (tierPose && this.stageManager.hasPose('fish', tierPose)) return tierPose
      }
      for (const alt of ['quota_empty', 'quota_broke', 'quota_count', 'oops']) {
        if (this.stageManager.hasPose(charId, alt)) return alt
      }
      return 'surprised'
    }

    if (this.stageManager.hasPose(charId, poseSpec)) return poseSpec
    if (fallbackPose && this.stageManager.hasPose(charId, fallbackPose)) return fallbackPose
    return 'pat'
  }

  _waitMs(run, ms) {
    return new Promise(resolve => {
      if (run.cancelled) return resolve()
      const timer = setTimeout(() => {
        run.timers.delete(timer)
        resolve()
      }, Math.max(0, ms))
      run.timers.add(timer)
    })
  }

  _waitClipEnd(run, charId, token) {
    return new Promise(resolve => {
      if (run.cancelled) return resolve()
      const timer = setTimeout(() => {
        run.clipWaiters.delete(token)
        resolve()
      }, CLIP_END_SAFETY_MS)
      run.clipWaiters.set(token, { charId, timer, resolve })
    })
  }

  _faceToward(charId, targetId) {
    const winA = this.stageManager.getPetWindow(charId)
    const winB = this.stageManager.getPetWindow(targetId)
    if (!winA || !winB) return
    const a = winA.getBounds()
    const b = winB.getBounds()
    const centerA = a.x + a.width / 2
    const centerB = b.x + b.width / 2
    const dir = centerB > centerA ? 'right' : 'left'
    this.stageManager.sendToPet(charId, 'scene:face', { dir })
  }

  _faceEachOther(idA, idB) {
    this._faceToward(idA, idB)
    this._faceToward(idB, idA)
  }

  _pickWalkPose(charId, preferPoses = null, dist = 0) {
    if (Array.isArray(preferPoses)) {
      const avail = preferPoses.filter(p => this.stageManager.hasPose(charId, p))
      if (avail.length) return pick(avail)
    }
    const available = ['walk_crab', 'walk_float'].filter(p => this.stageManager.hasPose(charId, p))
    let pose = available.length ? pick(available) : null
    const tooFar = p => dist / this._walkGait(charId, p).speed > 20
    // 选到的走法太慢就换螃蟹步；还要走 20 秒以上才跑过去
    if (pose && tooFar(pose) && available.includes('walk_crab')) pose = 'walk_crab'
    if (this.stageManager.hasPose(charId, 'run_left') && (!pose || tooFar(pose))) pose = 'run_left'
    return pose
  }

  // 某个走路动作的屏幕速度（px/s，按片段 groundPx 和窗口大小换算）和起步前的转身时长
  _walkGait(charId, pose) {
    const spec = pose ? this.stageManager.getPoseSpec(charId, pose) : null
    const win = this.stageManager.getPetWindow(charId)
    const width = win && !win.isDestroyed() ? win.getBounds().width : 300
    const pace = this._walkPace()
    const fps = Number(spec?.fps) || this.stageManager.getCharacterFps(charId) || 12
    const speed = Number(spec?.groundPx) > 0 ? Number(spec.groundPx) * fps * (width / 640) * pace : 40 * pace
    const fromFrame = Number(spec?.from) || 0
    const moveFrom = Number.isFinite(Number(spec?.moveFrom)) ? Number(spec.moveFrom) : fromFrame
    const introMs = Math.max(0, ((moveFrom - fromFrame) / fps) * 1000 / pace)
    return { spec, speed, introMs, pace }
  }

  async _walkTo(run, walkerId, targetId) {
    if (run.cancelled) return
    const walkerWin = this.stageManager.getPetWindow(walkerId)
    const targetWin = this.stageManager.getPetWindow(targetId)
    if (!walkerWin || !targetWin) return

    const wb = walkerWin.getBounds()
    const tb = targetWin.getBounds()
    const disp = screen.getDisplayMatching(wb) || screen.getPrimaryDisplay()
    const wa = disp.workArea

    const spacing = Math.round(Math.max(wb.width, tb.width) * 0.6)
    const minX = wa.x
    const maxX = Math.max(wa.x, wa.x + wa.width - wb.width)

    let destX = wb.x <= tb.x ? tb.x - spacing : tb.x + spacing
    destX = Math.max(minX, Math.min(maxX, destX))

    // 如果贴屏幕边缘导致与目标过度重叠，尝试走到另一侧
    if (Math.abs(destX - tb.x) < spacing * 0.5) {
      const alt = wb.x <= tb.x ? tb.x + spacing : tb.x - spacing
      const clampedAlt = Math.max(minX, Math.min(maxX, alt))
      if (Math.abs(clampedAlt - tb.x) > Math.abs(destX - tb.x)) {
        destX = clampedAlt
      }
    }

    if (Math.abs(destX - wb.x) < 10) {
      this._faceEachOther(walkerId, targetId)
      return
    }

    await this._walkToX(run, walkerId, destX)
    if (run.cancelled) return
    this._faceEachOther(walkerId, targetId)
  }

  // 让角色水平走到 destX（窗口左上角 x），走完保存位置。
  // 移动跟着走路片段走：先播转身（不动），迈步时按片段的 groundPx 匀速平移，到了再播转回正面。
  async _walkToX(run, walkerId, destX, { preferPoses = null } = {}) {
    if (run.cancelled) return
    const walkerWin = this.stageManager.getPetWindow(walkerId)
    if (!walkerWin || walkerWin.isDestroyed()) return
    const wb = walkerWin.getBounds()
    const wa = (screen.getDisplayMatching(wb) || screen.getPrimaryDisplay()).workArea
    const minX = wa.x
    const maxX = Math.max(wa.x, wa.x + wa.width - wb.width)
    destX = Math.max(minX, Math.min(maxX, Math.round(destX)))

    const startX = wb.x
    const startY = wb.y
    const dx = destX - startX
    const totalDist = Math.abs(dx)
    if (totalDist < 10) return

    const dirSign = dx > 0 ? 1 : -1
    this.stageManager.sendToPet(walkerId, 'scene:face', { dir: dx > 0 ? 'right' : 'left' })

    const walkPose = this._pickWalkPose(walkerId, preferPoses, totalDist)
    const { spec, speed, introMs, pace } = this._walkGait(walkerId, walkPose)

    if (spec) {
      this.stageManager.sendToPet(walkerId, 'scene:play', {
        token: `walk-${++this.tokenSeq}`,
        pose: walkPose,
        clip: spec.clips?.[0] || null,
        loop: true,
        waitEnd: false,
        rate: pace,
        statusLabel: '走动中',
      })
    }

    run.walkingCharId = walkerId
    await this._waitMs(run, introMs)
    if (run.cancelled) return

    await new Promise(resolve => {
      const startedAt = Date.now()
      const finishWalk = () => {
        clearInterval(iv)
        run.walkIntervals.delete(iv)
        if (run.walkingCharId === walkerId) run.walkingCharId = null
        resolve()
      }
      const iv = setInterval(() => {
        if (run.cancelled || walkerWin.isDestroyed()) {
          finishWalk()
          return
        }
        const traveled = ((Date.now() - startedAt) / 1000) * speed
        const done = traveled >= totalDist
        const curX = done ? destX : Math.round(startX + dirSign * traveled)
        try {
          // 用 setBounds 固定宽高：在缩放屏上反复 setPosition 会让窗口一点点变大
          walkerWin.setBounds({ x: Math.max(minX, Math.min(maxX, curX)), y: Math.round(startY), width: wb.width, height: wb.height })
        } catch {
          finishWalk()
          return
        }
        if (done) finishWalk()
      }, WALK_FPS_MS)
      run.walkIntervals.add(iv)
    })

    if (run.cancelled) return
    if (!walkerWin.isDestroyed()) {
      this.stageManager._setWindowBoundsSafe(walkerWin, { x: destX, y: Math.round(startY), width: wb.width, height: wb.height })
    }
    this.stageManager.saveWindowPosition(walkerId)

    // 转回正面
    if (spec?.exit) {
      const token = `walkexit-${++this.tokenSeq}`
      const wait = this._waitClipEnd(run, walkerId, token)
      this.stageManager.sendToPet(walkerId, 'scene:walk-exit', { token, rate: pace })
      await wait
    }
  }

  async _executeSteps(run, steps) {
    for (const step of steps) {
      if (run.cancelled) return
      if (!step || typeof step !== 'object') continue

      if (Number.isFinite(Number(step.chance)) && Math.random() > Number(step.chance)) {
        continue
      }

      const actors = this._resolveActorRef(step.who, run)
      if (!actors.length) {
        if (step.optional) continue
        continue
      }

      // 走动步骤
      if (step.walkTo) {
        const targets = this._resolveActorRef(step.walkTo, run)
        if (targets.length && actors[0] !== targets[0]) {
          await this._walkTo(run, actors[0], targets[0])
        }
        continue
      }

      const waitPromises = []
      const bubbleMs = this._bubbleMs()

      for (const actorId of actors) {
        if (run.cancelled) return
        if (!this._isVisible(actorId)) {
          if (step.optional) continue
          continue
        }

        const partnerId = this._findPartnerFor(actorId, run)

        // 朝向控制
        if (step.face) {
          if (step.face === 'left' || step.face === 'right') {
            this.stageManager.sendToPet(actorId, 'scene:face', { dir: step.face })
          } else if (step.face.startsWith('toward:')) {
            const ref = step.face.slice(7)
            const tIds = this._resolveActorRef(ref, run)
            if (tIds.length) this._faceToward(actorId, tIds[0])
          }
        }

        // 若设置了 onlyIfIdle 且该角色正在跟随外部工作：只说话，不打断她的工作动作
        const busyOnlySay = Boolean(step.onlyIfIdle) && !run.held.has(actorId)

        if (step.say && !step.pose && !step.clip) {
          const line = this._resolveDialogue(step.say, actorId, partnerId, run)
          if (line) {
            this.stageManager.sendToPet(actorId, 'scene:say', { line, bubbleMs })
          }
        } else if (busyOnlySay) {
          const line = this._resolveDialogue(step.line || step.say, actorId, partnerId, run)
          if (line) {
            this.stageManager.sendToPet(actorId, 'scene:say', { line, bubbleMs })
          }
        } else if (step.pose || step.clip) {
          const resolvedPose = step.pose ? this._resolvePose(actorId, step.pose, step.fallbackPose, run) : null
          const line = this._resolveDialogue(step.line || step.say, actorId, partnerId, run)
          const token = `sc-${++this.tokenSeq}`
          const waitEnd = step.wait === 'end'

          if (waitEnd) {
            waitPromises.push(this._waitClipEnd(run, actorId, token))
          }

          this.stageManager.sendToPet(actorId, 'scene:play', {
            token,
            pose: resolvedPose,
            clip: step.clip || null,
            line,
            bubbleMs,
            waitEnd,
            loop: Boolean(step.loop),
            statusLabel: run.sceneName,
          })
        } else if (step.line) {
          const line = this._resolveDialogue(step.line, actorId, partnerId, run)
          if (line) {
            this.stageManager.sendToPet(actorId, 'scene:say', { line, bubbleMs })
          }
        }
      }

      if (step.parallel && step.wait !== 'end') {
        continue
      }

      if (step.wait === 'end') {
        if (waitPromises.length) {
          await Promise.all(waitPromises)
        } else {
          await this._waitMs(run, 1800)
        }
      } else if (step.wait === 'bubble') {
        // 对白间隔 1.5~2.5 秒
        const paceMs = Math.round(1500 + Math.random() * 1000)
        await this._waitMs(run, paceMs)
      } else if (Number.isFinite(Number(step.wait)) && Number(step.wait) > 0) {
        await this._waitMs(run, Number(step.wait))
      }
    }
  }
}

module.exports = {
  Director,
}
