'use strict'

const fs = require('fs')
const path = require('path')
const { app, BrowserWindow } = require('electron')

const SETTINGS_VERSION = 3
const CHARACTER_IDS = ['claudia', 'gemini', 'fish']
const CLAUDIA_CHAT_MODELS = ['default', 'haiku', 'sonnet']
const OCR_LANGS = ['zh-Hans-CN', 'ja', 'en-US']
const FPS_POSITIONS = ['top-left', 'top-right']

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
    },
    interactions: {
      delegateTheater: true,
      walkAndMeet: true,
      pokeTease: true,
      festivalTogether: true,
      quotaLink: true,
      sleepContagion: true,
      frequency: 1.0,
      walkSpeed: 120,
      walkPace: 100,
      wanderLevel: 2,
      bubbleDurationSec: 3.0,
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
    if (migrated.interactions.walkSpeed === undefined) migrated.interactions.walkSpeed = 120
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
      walkSpeed: Math.round(clamp(inter.walkSpeed, 60, 240, def.interactions.walkSpeed)),
      walkPace: Math.round(clamp(inter.walkPace, 50, 150, def.interactions.walkPace)),
      wanderLevel: Math.round(clamp(inter.wanderLevel, 0, 3, def.interactions.wanderLevel)),
      bubbleDurationSec: roundTo(clamp(inter.bubbleDurationSec, 1.5, 6.0, def.interactions.bubbleDurationSec), 1),
    },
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
      this.settings = createDefaultSettings()
    }
    this.loaded = true
    if (needsSave) {
      this.save()
    }
    return this.get()
  }

  save() {
    const filePath = this.getFilePath()
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, JSON.stringify(this.settings, null, 2), 'utf8')
    } catch (err) {
      console.error('[pet3:settings] 保存设置失败:', err.message)
    }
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
    this.save()
    return this._emitAndBroadcast(prev)
  }

  onChange(fn) {
    if (typeof fn !== 'function') return () => {}
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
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
      if (pi.walkSpeed !== undefined) {
        next.interactions.walkSpeed = Math.round(clamp(pi.walkSpeed, 60, 240, next.interactions.walkSpeed))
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

    // 若在勿扰模式下手动打开显示或声音，自动退出勿扰并保留其余角色状态
    if (next.general.dnd && (charPatch.visible === true || charPatch.soundEnabled === true)) {
      next.general.dnd = false
      next.general.dndBackup = null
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
      const backup = target.general.dndBackup
      for (const id of CHARACTER_IDS) {
        if (backup && backup[id]) {
          target.characters[id].visible = backup[id].visible !== false
          target.characters[id].soundEnabled = Boolean(backup[id].soundEnabled)
        } else {
          target.characters[id].visible = true
        }
      }
      target.general.dnd = false
      target.general.dndBackup = null
    }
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
      next.general.dnd = false
      next.general.dndBackup = null
    }
    for (const id of CHARACTER_IDS) {
      next.characters[id].visible = flag
    }
    this.settings = normalizeSettings(next)
    this.save()
    return this._emitAndBroadcast(prev)
  }

  toggleHideAll() {
    const anyVisible = CHARACTER_IDS.some(id => this.settings.characters[id].visible)
    return this.setAllVisible(!anyVisible)
  }

  toggleMuteAll() {
    const prev = this.get()
    const next = this._cloneRaw()
    const anySound = CHARACTER_IDS.some(id => next.characters[id].soundEnabled)
    const nextSound = !anySound
    if (nextSound && next.general.dnd) {
      next.general.dnd = false
      next.general.dndBackup = null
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
