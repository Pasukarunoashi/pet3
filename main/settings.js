'use strict'

const fs = require('fs')
const path = require('path')
const { app, BrowserWindow } = require('electron')

const SETTINGS_VERSION = 3
const CHARACTER_IDS = ['claudia', 'gemini', 'fish']
const CLAUDIA_CHAT_MODELS = ['default', 'haiku', 'sonnet']
const OCR_LANGS = ['zh-Hans-CN', 'ja', 'en-US']
const FPS_POSITIONS = ['top-left', 'top-right']
const THEMES = ['system', 'light', 'dark']
const DEFAULT_HIDE_SHORTCUT = 'Ctrl+Alt+H'
const SAVE_DELAY_MS = 250

const DEFAULT_CHARACTER_NAMES = {
  claudia: 'Claudia',
  gemini: '吉米乃',
  fish: '小肥鱼',
}

const DEFAULT_BALANCE_THRESHOLDS = {
  full: 50,
  jingle: 20,
  normal: 10,
  count: 3,
}

function createDefaultCharacterSettings(id) {
  return {
    name: DEFAULT_CHARACTER_NAMES[id] || id,
    visible: true,
    scale: 100,
    volume: 65,
    soundEnabled: false,
    chatIntervalSec: 65,
    sleepMinutes: 10,
    x: null,
    y: null,
    disabledIdleClips: [],
  }
}

function createDefaultSettings() {
  return {
    version: SETTINGS_VERSION,
    general: {
      autoStart: false,
      alwaysOnTop: true,
      dnd: false,
      dndBackup: null,
      hiddenBackup: [],
      theme: 'system',
      hideShortcutEnabled: false,
      hideShortcut: DEFAULT_HIDE_SHORTCUT,
    },
    interactions: {
      delegateTheater: true,
      walkAndMeet: true,
      pokeTease: true,
      festivalTogether: true,
      quotaLink: true,
      sleepContagion: true,
      frequency: 1.0,
      walkPace: 100,
      wanderLevel: 2,
      bubbleDurationSec: 3.0,
    },
    reminders: {
      water: false,
      waterMin: 60,
      rest: false,
      restMin: 50,
      focusMin: 25,
      breakMin: 5,
      focusQuiet: true,
    },
    deepseek: {
      apiKeyEncrypted: '',
      pollIntervalMin: 30,
      balanceThresholds: { ...DEFAULT_BALANCE_THRESHOLDS },
    },
    extensions: {
      aiChat: false,
      aiChatClaudiaModel: 'default',
      ocr: false,
      ocrShortcut: 'Ctrl+Alt+O',
      ocrLang: 'zh-Hans-CN',
      fpsMonitor: false,
      fpsPosition: 'top-right',
      autoDndFullscreen: false,
    },
    characters: {
      claudia: createDefaultCharacterSettings('claudia'),
      gemini: createDefaultCharacterSettings('gemini'),
      fish: createDefaultCharacterSettings('fish'),
    },
  }
}

function clamp(val, min, max, fallback) {
  const num = Number(val)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, num))
}

function roundTo(val, digits = 1) {
  const factor = Math.pow(10, digits)
  return Math.round(val * factor) / factor
}

function sanitizeShortcut(raw, fallback = 'Ctrl+Alt+O') {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim().slice(0, 48)
  if (!trimmed) return fallback
  if (!/^[A-Za-z0-9+_-]+$/.test(trimmed)) return fallback
  return trimmed
}

function sanitizeBalanceThresholds(raw, base = DEFAULT_BALANCE_THRESHOLDS) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const def = base || DEFAULT_BALANCE_THRESHOLDS
  let full = roundTo(clamp(src.full, 0, 100000, def.full), 2)
  let jingle = roundTo(clamp(src.jingle, 0, 100000, def.jingle), 2)
  let normal = roundTo(clamp(src.normal, 0, 100000, def.normal), 2)
  let count = roundTo(clamp(src.count, 0, 100000, def.count), 2)

  // 保证阈值单调递减，避免档位错乱
  const sorted = [full, jingle, normal, count].sort((a, b) => b - a)
  return {
    full: sorted[0],
    jingle: sorted[1],
    normal: sorted[2],
    count: sorted[3],
  }
}

function sanitizeCharacterSettings(id, raw, base) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const def = base || createDefaultCharacterSettings(id)
  const nameRaw = typeof src.name === 'string' ? src.name.trim().slice(0, 24) : ''

  let disabledIdleClips = Array.isArray(def.disabledIdleClips) ? [...def.disabledIdleClips] : []
  if (Array.isArray(src.disabledIdleClips)) {
    disabledIdleClips = Array.from(
      new Set(
        src.disabledIdleClips
          .filter(x => typeof x === 'string' && x.trim() && !x.includes('..') && !x.includes('\\'))
          .slice(0, 500)
      )
    )
  }

  return {
    name: nameRaw || def.name || DEFAULT_CHARACTER_NAMES[id],
    visible: src.visible !== undefined ? Boolean(src.visible) : Boolean(def.visible),
    scale: Math.round(clamp(src.scale, 60, 160, def.scale)),
    volume: Math.round(clamp(src.volume, 0, 100, def.volume)),
    soundEnabled: src.soundEnabled !== undefined ? Boolean(src.soundEnabled) : Boolean(def.soundEnabled),
    chatIntervalSec: Math.round(clamp(src.chatIntervalSec, 40, 120, def.chatIntervalSec)),
    sleepMinutes: Math.round(clamp(src.sleepMinutes, 2, 60, def.sleepMinutes)),
    x: src.x === null ? null : Number.isFinite(Number(src.x)) ? Math.round(Number(src.x)) : def.x,
    y: src.y === null ? null : Number.isFinite(Number(src.y)) ? Math.round(Number(src.y)) : def.y,
    disabledIdleClips,
  }
}

function sanitizeDndBackup(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = {}
  for (const id of CHARACTER_IDS) {
    const entry = raw[id]
    if (entry && typeof entry === 'object') {
      out[id] = {
        visible: entry.visible !== false,
        soundEnabled: Boolean(entry.soundEnabled),
      }
    }
  }
  return Object.keys(out).length ? out : null
}

function sanitizeReminders(raw, def) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const flag = key => (src[key] !== undefined ? Boolean(src[key]) : def[key])
  const minutes = (key, min, max) => Math.round(clamp(src[key], min, max, def[key]))
  return {
    water: flag('water'),
    waterMin: minutes('waterMin', 15, 180),
    rest: flag('rest'),
    restMin: minutes('restMin', 20, 180),
    focusMin: minutes('focusMin', 5, 120),
    breakMin: minutes('breakMin', 1, 60),
    focusQuiet: flag('focusQuiet'),
  }
}

function migrateSettingsRaw(raw) {
  if (!raw || typeof raw !== 'object') return createDefaultSettings()
  const ver = Number(raw.version) || 1
  const migrated = JSON.parse(JSON.stringify(raw))

  // v1 -> v2 迁移：保留所有角色与旧互动设置，补充第二阶段新增互动开关与 DeepSeek 配置
  if (ver < 2) {
    migrated.interactions = migrated.interactions && typeof migrated.interactions === 'object'
      ? migrated.interactions
      : {}
    // 第一阶段这三个开关只是占位（不起作用、默认关）；第二阶段真正上线时统一打开，用户可再在面板关掉
    migrated.interactions.delegateTheater = true
    migrated.interactions.walkAndMeet = true
    migrated.interactions.festivalTogether = true
    if (migrated.interactions.pokeTease === undefined) migrated.interactions.pokeTease = true
    if (migrated.interactions.quotaLink === undefined) migrated.interactions.quotaLink = true
    if (migrated.interactions.sleepContagion === undefined) migrated.interactions.sleepContagion = true
    if (migrated.interactions.bubbleDurationSec === undefined) migrated.interactions.bubbleDurationSec = 3.0

    migrated.deepseek = {
      apiKeyEncrypted: '',
      pollIntervalMin: 30,
      balanceThresholds: { ...DEFAULT_BALANCE_THRESHOLDS },
    }
    migrated.version = 2
  }

  // v2 -> v3 迁移：补充第三阶段扩展功能默认配置与全屏自动勿扰开关（默认关）
  if (ver < 3) {
    migrated.extensions = migrated.extensions && typeof migrated.extensions === 'object'
      ? migrated.extensions
      : {}
    if (migrated.extensions.aiChatClaudiaModel === undefined) migrated.extensions.aiChatClaudiaModel = 'default'
    if (migrated.extensions.ocrShortcut === undefined) migrated.extensions.ocrShortcut = 'Ctrl+Alt+O'
    if (migrated.extensions.ocrLang === undefined) migrated.extensions.ocrLang = 'zh-Hans-CN'
    if (migrated.extensions.fpsPosition === undefined) migrated.extensions.fpsPosition = 'top-right'
    if (migrated.extensions.autoDndFullscreen === undefined) migrated.extensions.autoDndFullscreen = false
    migrated.version = 3
  }

  return migrated
}

function normalizeSettings(raw) {
  const def = createDefaultSettings()
  const src = migrateSettingsRaw(raw)
  const gen = src.general && typeof src.general === 'object' ? src.general : {}
  const inter = src.interactions && typeof src.interactions === 'object' ? src.interactions : {}
  const ds = src.deepseek && typeof src.deepseek === 'object' ? src.deepseek : {}
  const ext = src.extensions && typeof src.extensions === 'object' ? src.extensions : {}
  const chars = src.characters && typeof src.characters === 'object' ? src.characters : {}

  const encKey =
    typeof ds.apiKeyEncrypted === 'string' && /^[A-Za-z0-9+/=_-]{0,4096}$/.test(ds.apiKeyEncrypted.trim())
      ? ds.apiKeyEncrypted.trim()
      : ''

  const normalized = {
    version: SETTINGS_VERSION,
    general: {
      autoStart: Boolean(gen.autoStart),
      alwaysOnTop: gen.alwaysOnTop !== undefined ? Boolean(gen.alwaysOnTop) : def.general.alwaysOnTop,
      dnd: Boolean(gen.dnd),
      dndBackup: sanitizeDndBackup(gen.dndBackup),
      hiddenBackup: Array.isArray(gen.hiddenBackup) ? CHARACTER_IDS.filter(id => gen.hiddenBackup.includes(id)) : [],
      theme: THEMES.includes(gen.theme) ? gen.theme : def.general.theme,
      hideShortcutEnabled: Boolean(gen.hideShortcutEnabled),
      hideShortcut: sanitizeShortcut(gen.hideShortcut, def.general.hideShortcut),
    },
    interactions: {
      delegateTheater:
        inter.delegateTheater !== undefined ? Boolean(inter.delegateTheater) : def.interactions.delegateTheater,
      walkAndMeet:
        inter.walkAndMeet !== undefined ? Boolean(inter.walkAndMeet) : def.interactions.walkAndMeet,
      pokeTease:
        inter.pokeTease !== undefined ? Boolean(inter.pokeTease) : def.interactions.pokeTease,
      festivalTogether:
        inter.festivalTogether !== undefined ? Boolean(inter.festivalTogether) : def.interactions.festivalTogether,
      quotaLink:
        inter.quotaLink !== undefined ? Boolean(inter.quotaLink) : def.interactions.quotaLink,
      sleepContagion:
        inter.sleepContagion !== undefined ? Boolean(inter.sleepContagion) : def.interactions.sleepContagion,
      frequency: roundTo(clamp(inter.frequency, 0.5, 2.0, def.interactions.frequency), 1),
      walkPace: Math.round(clamp(inter.walkPace, 50, 150, def.interactions.walkPace)),
      wanderLevel: Math.round(clamp(inter.wanderLevel, 0, 3, def.interactions.wanderLevel)),
      bubbleDurationSec: roundTo(clamp(inter.bubbleDurationSec, 1.5, 6.0, def.interactions.bubbleDurationSec), 1),
    },
    reminders: sanitizeReminders(src.reminders, def.reminders),
    deepseek: {
      apiKeyEncrypted: encKey,
      pollIntervalMin: Math.round(clamp(ds.pollIntervalMin, 10, 240, def.deepseek.pollIntervalMin)),
      balanceThresholds: sanitizeBalanceThresholds(ds.balanceThresholds, def.deepseek.balanceThresholds),
    },
    extensions: {
      aiChat: Boolean(ext.aiChat),
      aiChatClaudiaModel: CLAUDIA_CHAT_MODELS.includes(ext.aiChatClaudiaModel)
        ? ext.aiChatClaudiaModel
        : def.extensions.aiChatClaudiaModel,
      ocr: Boolean(ext.ocr),
      ocrShortcut: sanitizeShortcut(ext.ocrShortcut, def.extensions.ocrShortcut),
      ocrLang: OCR_LANGS.includes(ext.ocrLang) ? ext.ocrLang : def.extensions.ocrLang,
      fpsMonitor: Boolean(ext.fpsMonitor),
      fpsPosition: FPS_POSITIONS.includes(ext.fpsPosition) ? ext.fpsPosition : def.extensions.fpsPosition,
      autoDndFullscreen: Boolean(ext.autoDndFullscreen),
    },
    characters: {},
  }

  for (const id of CHARACTER_IDS) {
    normalized.characters[id] = sanitizeCharacterSettings(id, chars[id], def.characters[id])
  }

  return normalized
}

/**
 * 构造发送给渲染进程与外部监听者的公开设置对象：
 * 绝不包含 DeepSeek 加密密文或明文 Key，仅暴露 hasApiKey 布尔值。
 */
function toPublicSettings(rawSettings) {
  const clone = JSON.parse(JSON.stringify(rawSettings))
  const hasApiKey = Boolean(clone.deepseek && clone.deepseek.apiKeyEncrypted)
  if (clone.deepseek) {
    delete clone.deepseek.apiKeyEncrypted
    clone.deepseek.hasApiKey = hasApiKey
  }
  return clone
}

class SettingsStore {
  constructor() {
    this.settings = createDefaultSettings()
    this.listeners = new Set()
    this.positionListeners = new Set()
    this.saveTimer = null
    this.loaded = false
  }

  getFilePath() {
    return path.join(app.getPath('userData'), 'settings.json')
  }

  _cloneRaw() {
    return JSON.parse(JSON.stringify(this.settings))
  }

  load() {
    const filePath = this.getFilePath()
    let needsSave = false
    try {
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, 'utf8')
        const parsed = JSON.parse(raw)
        const oldVersion = Number(parsed?.version) || 1
        this.settings = normalizeSettings(parsed)
        if (oldVersion < SETTINGS_VERSION) {
          needsSave = true
        }
      } else {
        this.settings = createDefaultSettings()
      }
    } catch (err) {
      console.error('[pet3:settings] 读取设置失败，使用默认值:', err.message)
      this._keepBrokenFile(filePath)
      this.settings = createDefaultSettings()
    }
    this.loaded = true
    if (needsSave) {
      this.flush()
    }
    return this.get()
  }

  // 设置文件读不出来时先留一份原件，免得下一次保存直接把它盖掉
  _keepBrokenFile(filePath) {
    try {
      fs.copyFileSync(filePath, `${filePath}.broken`)
    } catch {
      // 忽略
    }
  }

  // 拖滑杆时一秒会改很多次，合并成停手后写一次盘
  save() {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => this.flush(), SAVE_DELAY_MS)
  }

  // 立即写盘：先写临时文件再改名，中途断电也不会留下半个设置文件
  flush() {
    clearTimeout(this.saveTimer)
    this.saveTimer = null
    const filePath = this.getFilePath()
    const tmpPath = `${filePath}.tmp`
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(tmpPath, JSON.stringify(this.settings, null, 2), 'utf8')
      fs.renameSync(tmpPath, filePath)
    } catch (err) {
      console.error('[pet3:settings] 保存设置失败:', err.message)
    }
  }

  flushIfPending() {
    if (this.saveTimer) this.flush()
  }

  get() {
    return toPublicSettings(this.settings)
  }

  // 仅主进程内部使用：获取已加密的 DeepSeek Key（base64），永不暴露给渲染进程
  getDeepSeekEncryptedKey() {
    return this.settings.deepseek?.apiKeyEncrypted || ''
  }

  // 仅主进程内部使用：更新已加密的 DeepSeek Key（base64）
  setDeepSeekEncryptedKey(base64Cipher) {
    const prev = this.get()
    const next = this._cloneRaw()
    next.deepseek.apiKeyEncrypted = typeof base64Cipher === 'string' ? base64Cipher.trim() : ''
    this.settings = normalizeSettings(next)
    this.flush()
    return this._emitAndBroadcast(prev)
  }

  onChange(fn) {
    if (typeof fn !== 'function') return () => {}
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  onPositionSaved(fn) {
    this.positionListeners.add(fn)
  }

  // 记住角色走到 / 被拖到哪里。位置不影响任何行为，所以不走「设置变更」广播：
  // 免得每次溜达完都让三个角色重新应用一遍设置、把小动作计时清零。
  savePosition(id, x, y) {
    const cfg = this.settings.characters[id]
    if (!cfg || !Number.isFinite(x) || !Number.isFinite(y)) return
    const nx = Math.round(x)
    const ny = Math.round(y)
    if (cfg.x === nx && cfg.y === ny) return
    cfg.x = nx
    cfg.y = ny
    this.save()
    for (const fn of this.positionListeners) fn(id, nx, ny)
  }

  _emitAndBroadcast(prev) {
    const snapshot = this.get()
    for (const fn of this.listeners) {
      try {
        fn(snapshot, prev)
      } catch (err) {
        console.error('[pet3:settings] 监听回调异常:', err.message)
      }
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('settings:changed', snapshot)
      }
    }
    return snapshot
  }

  update(patch = {}) {
    const prev = this.get()
    const next = this._cloneRaw()

    if (patch.general && typeof patch.general === 'object') {
      if (patch.general.autoStart !== undefined) next.general.autoStart = Boolean(patch.general.autoStart)
      if (patch.general.alwaysOnTop !== undefined) next.general.alwaysOnTop = Boolean(patch.general.alwaysOnTop)
      if (patch.general.dnd !== undefined) {
        this._applyDndState(next, Boolean(patch.general.dnd))
      }
      for (const key of ['theme', 'hideShortcutEnabled', 'hideShortcut']) {
        if (patch.general[key] !== undefined) next.general[key] = patch.general[key]
      }
    }

    if (patch.reminders && typeof patch.reminders === 'object') {
      next.reminders = { ...next.reminders, ...patch.reminders }
    }

    if (patch.interactions && typeof patch.interactions === 'object') {
      const pi = patch.interactions
      if (pi.delegateTheater !== undefined) next.interactions.delegateTheater = Boolean(pi.delegateTheater)
      if (pi.walkAndMeet !== undefined) next.interactions.walkAndMeet = Boolean(pi.walkAndMeet)
      if (pi.pokeTease !== undefined) next.interactions.pokeTease = Boolean(pi.pokeTease)
      if (pi.festivalTogether !== undefined) next.interactions.festivalTogether = Boolean(pi.festivalTogether)
      if (pi.quotaLink !== undefined) next.interactions.quotaLink = Boolean(pi.quotaLink)
      if (pi.sleepContagion !== undefined) next.interactions.sleepContagion = Boolean(pi.sleepContagion)
      if (pi.frequency !== undefined) {
        next.interactions.frequency = roundTo(clamp(pi.frequency, 0.5, 2.0, next.interactions.frequency), 1)
      }
      if (pi.walkPace !== undefined) {
        next.interactions.walkPace = Math.round(clamp(pi.walkPace, 50, 150, next.interactions.walkPace))
      }
      if (pi.wanderLevel !== undefined) {
        next.interactions.wanderLevel = Math.round(clamp(pi.wanderLevel, 0, 3, next.interactions.wanderLevel))
      }
      if (pi.bubbleDurationSec !== undefined) {
        next.interactions.bubbleDurationSec = roundTo(
          clamp(pi.bubbleDurationSec, 1.5, 6.0, next.interactions.bubbleDurationSec),
          1
        )
      }
    }

    if (patch.deepseek && typeof patch.deepseek === 'object') {
      const pd = patch.deepseek
      // 注意：故意忽略 patch 中的 apiKeyEncrypted / hasApiKey，Key 只能通过专用加密 IPC 写入
      if (pd.pollIntervalMin !== undefined) {
        next.deepseek.pollIntervalMin = Math.round(clamp(pd.pollIntervalMin, 10, 240, next.deepseek.pollIntervalMin))
      }
      if (pd.balanceThresholds && typeof pd.balanceThresholds === 'object') {
        next.deepseek.balanceThresholds = sanitizeBalanceThresholds(
          { ...next.deepseek.balanceThresholds, ...pd.balanceThresholds },
          next.deepseek.balanceThresholds
        )
      }
    }

    if (patch.extensions && typeof patch.extensions === 'object') {
      const pe = patch.extensions
      if (pe.aiChat !== undefined) next.extensions.aiChat = Boolean(pe.aiChat)
      if (pe.aiChatClaudiaModel !== undefined && CLAUDIA_CHAT_MODELS.includes(pe.aiChatClaudiaModel)) {
        next.extensions.aiChatClaudiaModel = pe.aiChatClaudiaModel
      }
      if (pe.ocr !== undefined) next.extensions.ocr = Boolean(pe.ocr)
      if (pe.ocrShortcut !== undefined) {
        next.extensions.ocrShortcut = sanitizeShortcut(pe.ocrShortcut, next.extensions.ocrShortcut)
      }
      if (pe.ocrLang !== undefined && OCR_LANGS.includes(pe.ocrLang)) {
        next.extensions.ocrLang = pe.ocrLang
      }
      if (pe.fpsMonitor !== undefined) next.extensions.fpsMonitor = Boolean(pe.fpsMonitor)
      if (pe.fpsPosition !== undefined && FPS_POSITIONS.includes(pe.fpsPosition)) {
        next.extensions.fpsPosition = pe.fpsPosition
      }
      if (pe.autoDndFullscreen !== undefined) next.extensions.autoDndFullscreen = Boolean(pe.autoDndFullscreen)
    }

    if (patch.characters && typeof patch.characters === 'object') {
      for (const id of CHARACTER_IDS) {
        if (patch.characters[id] && typeof patch.characters[id] === 'object') {
          next.characters[id] = sanitizeCharacterSettings(
            id,
            { ...next.characters[id], ...patch.characters[id] },
            next.characters[id]
          )
        }
      }
    }

    this.settings = normalizeSettings(next)
    this.save()
    return this._emitAndBroadcast(prev)
  }

  updateCharacter(id, charPatch = {}) {
    if (!CHARACTER_IDS.includes(id)) return this.get()
    const prev = this.get()
    const next = this._cloneRaw()

    // 勿扰时手动打开某一位的显示或声音：退出勿扰，其余角色继续藏着，但各自的声音设置要还回去
    if (next.general.dnd && (charPatch.visible === true || charPatch.soundEnabled === true)) {
      this._leaveDnd(next, { restoreVisible: false })
    }

    next.characters[id] = sanitizeCharacterSettings(
      id,
      { ...next.characters[id], ...charPatch },
      next.characters[id]
    )

    this.settings = normalizeSettings(next)
    this.save()
    return this._emitAndBroadcast(prev)
  }

  _applyDndState(target, enabled) {
    if (enabled === target.general.dnd) return
    if (enabled) {
      const backup = {}
      for (const id of CHARACTER_IDS) {
        backup[id] = {
          visible: Boolean(target.characters[id].visible),
          soundEnabled: Boolean(target.characters[id].soundEnabled),
        }
        target.characters[id].visible = false
        target.characters[id].soundEnabled = false
      }
      target.general.dnd = true
      target.general.dndBackup = backup
    } else {
      this._leaveDnd(target)
    }
  }

  // 退出勿扰，把进入勿扰前的声音（和显示状态）还原
  _leaveDnd(target, { restoreVisible = true } = {}) {
    const backup = target.general.dndBackup
    for (const id of CHARACTER_IDS) {
      const saved = backup?.[id]
      if (saved) target.characters[id].soundEnabled = Boolean(saved.soundEnabled)
      if (restoreVisible) target.characters[id].visible = saved ? saved.visible !== false : true
    }
    target.general.dnd = false
    target.general.dndBackup = null
  }

  setDnd(enabled) {
    return this.update({ general: { dnd: Boolean(enabled) } })
  }

  toggleDnd() {
    return this.setDnd(!this.settings.general.dnd)
  }

  setAllVisible(visible) {
    const prev = this.get()
    const next = this._cloneRaw()
    const flag = Boolean(visible)
    if (flag && next.general.dnd) {
      this._leaveDnd(next)
    }
    if (!flag && !next.general.dnd) {
      next.general.hiddenBackup = CHARACTER_IDS.filter(id => next.characters[id].visible)
    }
    for (const id of CHARACTER_IDS) {
      next.characters[id].visible = flag
    }
    this.settings = normalizeSettings(next)
    this.save()
    return this._emitAndBroadcast(prev)
  }

  isAnyVisible() {
    return CHARACTER_IDS.some(id => this.settings.characters[id].visible)
  }

  // 藏起来 / 叫出来。叫出来时只恢复藏之前在场的那几位，不会把平时就关着的也带出来
  toggleHideAll() {
    if (this.settings.general.dnd) return this.setDnd(false)
    if (this.isAnyVisible()) return this.setAllVisible(false)
    const saved = this.settings.general.hiddenBackup
    if (!saved.length) return this.setAllVisible(true)
    return this.update({ characters: Object.fromEntries(saved.map(id => [id, { visible: true }])) })
  }

  toggleMuteAll() {
    const prev = this.get()
    const next = this._cloneRaw()
    const anySound = CHARACTER_IDS.some(id => next.characters[id].soundEnabled)
    const nextSound = !anySound
    if (nextSound && next.general.dnd) {
      this._leaveDnd(next)
    }
    for (const id of CHARACTER_IDS) {
      next.characters[id].soundEnabled = nextSound
    }
    this.settings = normalizeSettings(next)
    this.save()
    return this._emitAndBroadcast(prev)
  }
}

module.exports = {
  SETTINGS_VERSION,
  CHARACTER_IDS,
  DEFAULT_CHARACTER_NAMES,
  DEFAULT_BALANCE_THRESHOLDS,
  createDefaultSettings,
  SettingsStore,
}
