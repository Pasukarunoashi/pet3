'use strict'

const fs = require('fs')
const path = require('path')
const { BrowserWindow, Menu, screen } = require('electron')
const { CHARACTER_IDS } = require('./settings')

const PROJECT_ROOT = path.resolve(__dirname, '..')
const CHARACTERS_DIR = path.join(PROJECT_ROOT, 'characters')
const PET_HTML = path.join(PROJECT_ROOT, 'renderer', 'pet', 'index.html')
const PET_PRELOAD = path.join(PROJECT_ROOT, 'preload', 'pet-preload.js')

const BASE_SIZE = 300
const DEFAULT_GAP = 12
const DEFAULT_MARGIN_RIGHT = 24
const DEFAULT_MARGIN_BOTTOM = 16
const MIN_ON_SCREEN_RATIO = 0.4
const SIZE_PRESETS = [
  { label: '小', scale: 75 },
  { label: '标准', scale: 100 },
  { label: '大', scale: 130 },
]

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/')
}

function clipBaseName(relPath) {
  const clean = toPosix(relPath)
  const idx = clean.lastIndexOf('/')
  return idx >= 0 ? clean.slice(idx + 1) : clean
}

function scanWebmRecursive(baseDir, prefix = '', out = []) {
  if (!fs.existsSync(baseDir)) return out
  let entries = []
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true })
  } catch {
    return out
  }

  for (const entry of entries) {
    const full = path.join(baseDir, entry.name)
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      scanWebmRecursive(full, rel, out)
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.webm')) {
      out.push(toPosix(rel.slice(0, -5)))
    }
  }
  return out
}

function scanAudioFiles(audioDir) {
  if (!audioDir || !fs.existsSync(audioDir)) return []
  try {
    return fs
      .readdirSync(audioDir)
      .filter(name => name.toLowerCase().endsWith('.m4a'))
      .map(name => name.slice(0, -4))
  } catch {
    return []
  }
}

function matchesAnyKeyword(text, keywords) {
  if (!Array.isArray(keywords) || !keywords.length) return false
  const lower = String(text || '').toLowerCase()
  return keywords.some(kw => lower.includes(String(kw).toLowerCase()))
}

function resolveCharacter(id) {
  const cfgPath = path.join(CHARACTERS_DIR, `${id}.json`)
  let raw = null
  try {
    raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
  } catch (err) {
    console.error(`[pet3:stage] 读取角色配置失败 (${id}):`, err.message)
    raw = {
      id,
      name: id,
      accent: '#7c5ce6',
      assetDir: `assets/${id}/anim`,
      audioDir: null,
      canvas: [640, 360],
      fps: 12,
      crop: [140, 0, 500, 360],
      hitbox: [[200, 40, 440, 330]],
      noMirror: [],
      poses: {},
      idlePools: {},
      lines: {},
      clipLines: {},
    }
  }

  const assetAbsDir = path.join(PROJECT_ROOT, raw.assetDir || `assets/${id}/anim`)
  const scannedClips = scanWebmRecursive(assetAbsDir)
  scannedClips.sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const scannedSet = new Set(scannedClips)

  const basenameMap = new Map()
  for (const rel of scannedClips) {
    const base = clipBaseName(rel)
    if (!basenameMap.has(base)) basenameMap.set(base, rel)
  }

  const audioAbsDir = raw.audioDir ? path.join(PROJECT_ROOT, raw.audioDir) : null
  const audioIds = scanAudioFiles(audioAbsDir)

  const listInDir = dirName => {
    const cleanDir = toPosix(dirName).replace(/^\/+|\/+$/g, '')
    if (!cleanDir || cleanDir === '*') return [...scannedClips]
    const prefix = `${cleanDir}/`
    return scannedClips.filter(c => c.startsWith(prefix))
  }

  // 解析全部 poses
  const resolvedPoses = {}
  const rawPoses = raw.poses && typeof raw.poses === 'object' ? raw.poses : {}
  for (const [poseName, spec] of Object.entries(rawPoses)) {
    if (!spec || typeof spec !== 'object') continue
    let clips = []

    if (Array.isArray(spec.clips) && spec.clips.length) {
      for (const c of spec.clips) {
        const clean = toPosix(c)
        if (scannedSet.has(clean)) {
          clips.push(clean)
        } else if (basenameMap.has(clean)) {
          clips.push(basenameMap.get(clean))
        }
      }
    } else if (spec.clipDir) {
      let pool = listInDir(spec.clipDir)
      if (Array.isArray(spec.clipExcludeKeywords) && spec.clipExcludeKeywords.length) {
        pool = pool.filter(rel => !matchesAnyKeyword(clipBaseName(rel), spec.clipExcludeKeywords))
      }

      let candidates = pool
      if (Array.isArray(spec.clipKeywords) && spec.clipKeywords.length) {
        if (spec.preferKeywordOrder) {
          candidates = []
          for (const kw of spec.clipKeywords) {
            const hits = pool.filter(rel => matchesAnyKeyword(clipBaseName(rel), [kw]))
            if (hits.length) {
              candidates = hits
              break
            }
          }
        } else {
          candidates = pool.filter(rel => matchesAnyKeyword(clipBaseName(rel), spec.clipKeywords))
        }
      }

      if (!candidates.length && spec.fallbackDir) {
        candidates = listInDir(spec.fallbackDir)
      }
      clips = candidates
    }

    if (clips.length) {
      const nextPose = { ...spec, clips }
      delete nextPose.clipDir
      delete nextPose.clipKeywords
      delete nextPose.clipExcludeKeywords
      delete nextPose.preferKeywordOrder
      delete nextPose.fallbackDir
      resolvedPoses[poseName] = nextPose
    }
  }

  // 确保 idle 始终有兜底片段
  if (!resolvedPoses.idle || !resolvedPoses.idle.clips.length) {
    if (scannedClips.length) {
      resolvedPoses.idle = { clips: [scannedClips[0]], loop: true }
    }
  }

  // 复制并过滤 idlePools
  const resolvedIdlePools = {}
  const rawPools = raw.idlePools && typeof raw.idlePools === 'object' ? raw.idlePools : {}
  for (const [poolName, poseList] of Object.entries(rawPools)) {
    if (!Array.isArray(poseList)) continue
    const valid = poseList.filter(p => resolvedPoses[p] && resolvedPoses[p].clips.length)
    if (valid.length) resolvedIdlePools[poolName] = valid
  }

  // 动态按文件夹构建闲置动作池（主要用于小肥鱼 assets/fish/random）
  const fishRandomBucketOf = new Map()
  if (raw.autoIdlePoolsFromDir && typeof raw.autoIdlePoolsFromDir === 'object') {
    const autoCfg = raw.autoIdlePoolsFromDir
    const dirClips = listInDir(autoCfg.dir || 'random')
    const excludeKw = Array.isArray(autoCfg.excludeKeywords) ? autoCfg.excludeKeywords : []
    const buckets = autoCfg.buckets && typeof autoCfg.buckets === 'object' ? autoCfg.buckets : {}

    let idx = 0
    for (const rel of dirClips) {
      const base = clipBaseName(rel)
      if (excludeKw.length && matchesAnyKeyword(base, excludeKw)) continue

      let chosenBucket = 'other'
      for (const [bucketName, kws] of Object.entries(buckets)) {
        if (matchesAnyKeyword(base, kws)) {
          chosenBucket = bucketName
          break
        }
      }
      fishRandomBucketOf.set(rel, chosenBucket)

      const poseKey = `auto_${chosenBucket}_${idx++}`
      resolvedPoses[poseKey] = { clips: [rel], once: true }
      if (!resolvedIdlePools[chosenBucket]) resolvedIdlePools[chosenBucket] = []
      resolvedIdlePools[chosenBucket].push(poseKey)
    }
  }

  // 统计哪些片段属于闲置池
  const idleClipSet = new Set()
  for (const poseList of Object.values(resolvedIdlePools)) {
    for (const poseName of poseList) {
      for (const c of resolvedPoses[poseName]?.clips || []) {
        idleClipSet.add(c)
      }
    }
  }

  // 节日动作也会在节日期间自己做，同样可以屏蔽
  for (const [poseName, spec] of Object.entries(resolvedPoses)) {
    if (poseName.startsWith('fest_')) spec.clips.forEach(c => idleClipSet.add(c))
  }

  // 构建控制面板“动作库”分类目录
  const actionCatalog = buildActionCatalog(id, raw, scannedClips, resolvedPoses, resolvedIdlePools, idleClipSet, fishRandomBucketOf)

  const config = {
    id: raw.id || id,
    name: raw.name || id,
    accent: raw.accent || '#7c5ce6',
    greeting: raw.greeting || '',
    chatPersona: typeof raw.chatPersona === 'string' ? raw.chatPersona : '',
    assetDir: toPosix(raw.assetDir || `assets/${id}/anim`),
    audioDir: raw.audioDir ? toPosix(raw.audioDir) : null,
    canvas: Array.isArray(raw.canvas) && raw.canvas.length === 2 ? raw.canvas : [640, 360],
    fps: Number(raw.fps) || 12,
    crop: Array.isArray(raw.crop) && raw.crop.length === 4 ? raw.crop : [140, 0, 500, 360],
    hitbox: Array.isArray(raw.hitbox) && raw.hitbox.length ? raw.hitbox : [[200, 40, 440, 330]],
    noMirror: Array.isArray(raw.noMirror) ? raw.noMirror : [],
    quotaTiers: Array.isArray(raw.quotaTiers) ? raw.quotaTiers : [],
    poses: resolvedPoses,
    idlePools: resolvedIdlePools,
    poolLabels: raw.poolLabels && typeof raw.poolLabels === 'object' ? raw.poolLabels : {},
    lines: raw.lines && typeof raw.lines === 'object' ? raw.lines : {},
    clipLines: raw.clipLines && typeof raw.clipLines === 'object' ? raw.clipLines : {},
    audioIds,
  }

  return {
    id,
    config,
    validClips: scannedSet,
    scannedClips,
    actionCatalog,
  }
}

function buildActionCatalog(id, raw, scannedClips, poses, idlePools, idleClipSet, fishRandomBucketOf) {
  const categoryMap = new Map()
  const addToCat = (cat, rel) => {
    if (!categoryMap.has(cat)) categoryMap.set(cat, [])
    const list = categoryMap.get(cat)
    if (!list.some(item => item.id === rel)) {
      list.push({
        id: rel,
        name: clipBaseName(rel),
        inIdle: idleClipSet.has(rel),
      })
    }
  }

  if (id === 'gemini') {
    const actionsPath = path.join(PROJECT_ROOT, 'assets', 'gemini', 'actions.json')
    const clipToCat = new Map()
    try {
      const parsed = JSON.parse(fs.readFileSync(actionsPath, 'utf8'))
      if (Array.isArray(parsed?.animations)) {
        for (const a of parsed.animations) {
          if (a && a.id && a.category) clipToCat.set(a.id, a.category)
        }
      }
    } catch {
      // 忽略，使用默认归类
    }

    for (const rel of scannedClips) {
      const cat = clipToCat.get(clipBaseName(rel)) || '其他'
      addToCat(cat, rel)
    }
  } else if (id === 'fish') {
    const folderLabels = {
      idle: '待机',
      click: '点击回应',
      drag: '拖拽',
      move: '移动',
      turn: '转向',
      'events/balance': '余额动作',
    }
    const poolLabels = raw.poolLabels || {}

    for (const rel of scannedClips) {
      let cat = '其他'
      if (rel.startsWith('events/balance/')) {
        cat = folderLabels['events/balance']
      } else if (rel.startsWith('random/')) {
        const bucket = fishRandomBucketOf.get(rel)
        cat = bucket && poolLabels[bucket] ? `闲置 · ${poolLabels[bucket]}` : '闲置随机'
      } else {
        const top = rel.split('/')[0]
        cat = folderLabels[top] || top || '其他'
      }
      addToCat(cat, rel)
    }
  } else {
    // Claudia：按姿态分组与 idlePools 归类
    const poolLabels = raw.poolLabels || {}
    const assigned = new Set()

    const fixedGroups = [
      ['待机与互动', ['idle', 'sleeping', 'drag', 'pat', 'pout', 'surprised', 'bye']],
      ['工作状态', ['listening', 'thinking', 'reading', 'writing', 'running', 'searching', 'delegating', 'asking', 'busy', 'swamped', 'compact', 'happy', 'proud', 'oops', 'sorry']],
      ['时段问候', ['greet_morning', 'greet_noon', 'greet_afternoon', 'greet_evening', 'greet_night']],
      ['节日动作', ['fest_newyear', 'fest_spring', 'fest_lantern', 'fest_dragonboat', 'fest_qixi', 'fest_midautumn', 'fest_chongyang', 'fest_halloween', 'fest_christmas']],
      ['额度动作', ['quota_full', 'quota_jingle', 'quota_count', 'quota_empty', 'quota_broke']],
      ['移动动作', ['walk_crab', 'walk_float', 'run_left']],
    ]

    for (const [catName, poseNames] of fixedGroups) {
      for (const p of poseNames) {
        for (const rel of poses[p]?.clips || []) {
          addToCat(catName, rel)
          assigned.add(rel)
        }
      }
    }

    for (const [poolName, poseNames] of Object.entries(idlePools)) {
      const catName = poolLabels[poolName] || poolName
      for (const p of poseNames) {
        for (const rel of poses[p]?.clips || []) {
          addToCat(catName, rel)
          assigned.add(rel)
        }
      }
    }

    for (const rel of scannedClips) {
      if (!assigned.has(rel)) {
        addToCat('其他动作', rel)
      }
    }
  }

  return Array.from(categoryMap.entries()).map(([category, clips]) => ({
    category,
    clips,
  }))
}

class StageManager {
  constructor(settingsStore, callbacks = {}) {
    this.settingsStore = settingsStore
    this.callbacks = callbacks
    this.characters = new Map()
    this.windows = new Map()
    this.dragStates = new Map()
    this.petStatuses = new Map()
    this.displacedPets = new Set()
    this.autoDnd = false

    for (const id of CHARACTER_IDS) {
      this.petStatuses.set(id, { pose: 'idle', label: '待机中', updatedAt: Date.now() })
    }
  }

  loadCharacters() {
    this.characters.clear()
    for (const id of CHARACTER_IDS) {
      const resolved = resolveCharacter(id)
      this.characters.set(id, resolved)
    }
  }

  isValidCharacterId(id) {
    return CHARACTER_IDS.includes(id)
  }

  isValidClip(id, clip) {
    if (!this.isValidCharacterId(id) || typeof clip !== 'string') return false
    if (!clip || clip.includes('..') || clip.includes('\\') || path.isAbsolute(clip)) return false
    const data = this.characters.get(id)
    return Boolean(data && data.validClips.has(clip))
  }

  getCharacterData(id) {
    return this.characters.get(id) || null
  }

  getCatalogSummary() {
    const out = {}
    for (const id of CHARACTER_IDS) {
      const data = this.characters.get(id)
      out[id] = {
        id,
        accent: data?.config?.accent || '#7c5ce6',
        defaultName: data?.config?.name || id,
        hasAudio: Boolean(data?.config?.audioDir && data?.config?.audioIds?.length),
        clipCount: data?.scannedClips?.length || 0,
        catalog: data?.actionCatalog || [],
      }
    }
    return out
  }

  getPetStatuses() {
    const out = {}
    for (const id of CHARACTER_IDS) {
      out[id] = this.petStatuses.get(id) || { pose: 'idle', label: '待机中', updatedAt: Date.now() }
    }
    return out
  }

  updatePetStatus(id, status) {
    if (!this.isValidCharacterId(id) || !status || typeof status !== 'object') return
    const next = {
      pose: typeof status.pose === 'string' ? status.pose.slice(0, 48) : 'idle',
      label: typeof status.label === 'string' ? status.label.slice(0, 48) : '待机中',
      updatedAt: Date.now(),
    }
    this.petStatuses.set(id, next)
    if (typeof this.callbacks.onPetStatusChanged === 'function') {
      this.callbacks.onPetStatusChanged(id, next)
    }
  }

  getWindowSizeFor(id, settings = this.settingsStore.get()) {
    const scale = settings.characters[id]?.scale || 100
    return Math.round((BASE_SIZE * scale) / 100)
  }

  computeDefaultPositions(settings = this.settingsStore.get()) {
    const wa = screen.getPrimaryDisplay().workArea
    const order = ['claudia', 'gemini', 'fish']
    const sizes = order.map(id => this.getWindowSizeFor(id, settings))
    const totalWidth = sizes.reduce((acc, s) => acc + s, 0) + DEFAULT_GAP * (order.length - 1)
    let cursorX = Math.max(wa.x + 8, wa.x + wa.width - DEFAULT_MARGIN_RIGHT - totalWidth)

    const result = {}
    for (let i = 0; i < order.length; i++) {
      const id = order[i]
      const size = sizes[i]
      result[id] = {
        x: Math.round(cursorX),
        y: Math.round(wa.y + wa.height - DEFAULT_MARGIN_BOTTOM - size),
        size,
      }
      cursorX += size + DEFAULT_GAP
    }
    return result
  }

  resolveInitialBounds(id, settings = this.settingsStore.get()) {
    const charCfg = settings.characters[id]
    const size = this.getWindowSizeFor(id, settings)

    if (Number.isFinite(charCfg?.x) && Number.isFinite(charCfg?.y)) {
      const displays = screen.getAllDisplays()
      const cx = charCfg.x + size / 2
      const cy = charCfg.y + size / 2
      const visible = displays.some(d => {
        const wa = d.workArea
        return cx >= wa.x && cx <= wa.x + wa.width && cy >= wa.y && cy <= wa.y + wa.height
      })
      if (visible) {
        return { x: Math.round(charCfg.x), y: Math.round(charCfg.y), width: size, height: size }
      }
    }

    const defaults = this.computeDefaultPositions(settings)
    const def = defaults[id]
    return { x: def.x, y: def.y, width: size, height: size }
  }

  setAutoDnd(enabled) {
    const next = Boolean(enabled)
    if (next === this.autoDnd) return
    this.autoDnd = next
    this.applySettings(this.settingsStore.get())
    this.broadcastToPets('pet:runtime-state', { autoDnd: this.autoDnd })
  }

  isAutoDnd() {
    return Boolean(this.autoDnd)
  }

  createAllWindows() {
    const settings = this.settingsStore.get()
    for (const id of CHARACTER_IDS) {
      this.createPetWindow(id, settings)
    }
  }

  createPetWindow(id, settings = this.settingsStore.get()) {
    if (this.windows.has(id) && !this.windows.get(id).isDestroyed()) {
      return this.windows.get(id)
    }

    const bounds = this.resolveInitialBounds(id, settings)
    const charSettings = settings.characters[id]
    const shouldShow = Boolean(charSettings?.visible) && !settings.general.dnd && !this.autoDnd

    const win = new BrowserWindow({
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      show: shouldShow,
      transparent: true,
      frame: false,
      alwaysOnTop: Boolean(settings.general.alwaysOnTop),
      skipTaskbar: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      hasShadow: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: PET_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    win.setIgnoreMouseEvents(true, { forward: true })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', e => e.preventDefault())

    win.loadFile(PET_HTML, { query: { id } })

    win.on('closed', () => {
      this.windows.delete(id)
      this.dragStates.delete(id)
    })

    this.windows.set(id, win)
    return win
  }

  getPetWindow(id) {
    const win = this.windows.get(id)
    return win && !win.isDestroyed() ? win : null
  }

  getIdForWebContents(webContents) {
    for (const [id, win] of this.windows.entries()) {
      if (!win.isDestroyed() && win.webContents === webContents) {
        return id
      }
    }
    return null
  }

  sendToPet(id, channel, payload) {
    const win = this.getPetWindow(id)
    if (win) {
      win.webContents.send(channel, payload)
    }
  }

  broadcastToPets(channel, payload) {
    for (const id of CHARACTER_IDS) {
      this.sendToPet(id, channel, payload)
    }
  }

  _setWindowBoundsSafe(win, bounds) {
    if (!win || win.isDestroyed()) return
    const wasResizable = win.isResizable()
    if (!wasResizable) win.setResizable(true)
    win.setBounds(bounds)
    if (!wasResizable) win.setResizable(false)
  }

  applySettings(settings, prevSettings = null) {
    const alwaysOnTop = Boolean(settings.general.alwaysOnTop)
    const dnd = Boolean(settings.general.dnd) || Boolean(this.autoDnd)

    for (const id of CHARACTER_IDS) {
      const win = this.getPetWindow(id)
      if (!win) continue

      if (win.isAlwaysOnTop() !== alwaysOnTop) win.setAlwaysOnTop(alwaysOnTop)

      const charCfg = settings.characters[id]
      const prevCharCfg = prevSettings?.characters?.[id]

      const wantVisible = Boolean(charCfg.visible) && !dnd
      if (wantVisible && !win.isVisible()) {
        win.showInactive()
      } else if (!wantVisible && win.isVisible()) {
        win.hide()
      }

      const targetSize = this.getWindowSizeFor(id, settings)
      const [curW, curH] = win.getSize()
      if (curW !== targetSize || curH !== targetSize) {
        const [curX, curY] = win.getPosition()
        // 缩放时保持脚底居中对齐，视觉上不乱跳
        const nextX = curX + Math.round((curW - targetSize) / 2)
        const nextY = curY + (curH - targetSize)
        this._setWindowBoundsSafe(win, { x: nextX, y: nextY, width: targetSize, height: targetSize })
      } else if (
        prevCharCfg &&
        charCfg.x !== null &&
        charCfg.y !== null &&
        (prevCharCfg.x !== charCfg.x || prevCharCfg.y !== charCfg.y) &&
        !this.dragStates.has(id)
      ) {
        const [curX, curY] = win.getPosition()
        if (curX !== charCfg.x || curY !== charCfg.y) {
          this._setWindowBoundsSafe(win, { x: charCfg.x, y: charCfg.y, width: targetSize, height: targetSize })
        }
      }
    }
  }

  resetPosition(id) {
    if (!this.isValidCharacterId(id)) return
    const settings = this.settingsStore.get()
    const defaults = this.computeDefaultPositions(settings)
    const def = defaults[id]
    const win = this.getPetWindow(id)
    if (win) {
      this._setWindowBoundsSafe(win, { x: def.x, y: def.y, width: def.size, height: def.size })
    }
    this._rememberPosition(id, def.x, def.y)
  }

  _rememberPosition(id, x, y) {
    this.displacedPets.delete(id)
    this.settingsStore.savePosition(id, x, y)
  }

  _onScreenRatio(bounds) {
    let best = 0
    for (const { bounds: b } of screen.getAllDisplays()) {
      const w = Math.min(bounds.x + bounds.width, b.x + b.width) - Math.max(bounds.x, b.x)
      const h = Math.min(bounds.y + bounds.height, b.y + b.height) - Math.max(bounds.y, b.y)
      if (w > 0 && h > 0) best = Math.max(best, (w * h) / (bounds.width * bounds.height))
    }
    return best
  }

  // 拔掉显示器或改了分辨率后，把掉到屏幕外的角色接回来；那块屏幕回来时再送回原位
  keepPetsOnScreen() {
    const settings = this.settingsStore.get()
    for (const id of CHARACTER_IDS) {
      const win = this.getPetWindow(id)
      if (!win || this.dragStates.has(id)) continue
      const bounds = win.getBounds()
      const { x, y } = settings.characters[id]

      if (this.displacedPets.has(id) && Number.isFinite(x) && Number.isFinite(y)) {
        const home = { ...bounds, x, y }
        if (this._onScreenRatio(home) >= MIN_ON_SCREEN_RATIO) {
          this._setWindowBoundsSafe(win, home)
          this.displacedPets.delete(id)
          continue
        }
      }
      if (this._onScreenRatio(bounds) >= MIN_ON_SCREEN_RATIO) continue

      const wa = screen.getDisplayMatching(bounds).workArea
      this._setWindowBoundsSafe(win, {
        ...bounds,
        x: Math.max(wa.x, Math.min(wa.x + wa.width - bounds.width, bounds.x)),
        y: Math.max(wa.y, Math.min(wa.y + wa.height - bounds.height, bounds.y)),
      })
      this.displacedPets.add(id)
    }
  }

  setIgnoreMouse(id, ignore) {
    const win = this.getPetWindow(id)
    if (!win || this.dragStates.has(id)) return
    win.setIgnoreMouseEvents(Boolean(ignore), { forward: true })
  }

  isPetVisible(id) {
    const settings = this.settingsStore.get()
    if (settings.general?.dnd || this.autoDnd) return false
    if (!settings.characters?.[id]?.visible) return false
    const win = this.getPetWindow(id)
    return Boolean(win && win.isVisible())
  }

  hasPose(id, poseName) {
    const data = this.characters.get(id)
    const spec = data?.config?.poses?.[poseName]
    return Boolean(spec && Array.isArray(spec.clips) && spec.clips.length)
  }

  getCharacterFps(id) {
    return Number(this.characters.get(id)?.config?.fps) || 12
  }

  getPoseSpec(id, poseName) {
    const data = this.characters.get(id)
    const spec = data?.config?.poses?.[poseName]
    return spec && Array.isArray(spec.clips) && spec.clips.length ? spec : null
  }

  getPoolPoses(id, poolName) {
    const data = this.characters.get(id)
    const list = data?.config?.idlePools?.[poolName]
    if (!Array.isArray(list)) return []
    return list.filter(p => this.hasPose(id, p))
  }

  saveWindowPosition(id) {
    const win = this.getPetWindow(id)
    if (!win) return
    const [x, y] = win.getPosition()
    this._rememberPosition(id, x, y)
  }

  startDrag(id) {
    const win = this.getPetWindow(id)
    if (!win) return
    this.callbacks.onPetUserInteract?.(id, 'drag')
    const cursor = screen.getCursorScreenPoint()
    const bounds = win.getBounds()
    this.dragStates.set(id, {
      cursorX: cursor.x,
      cursorY: cursor.y,
      winX: bounds.x,
      winY: bounds.y,
      width: bounds.width,
      height: bounds.height,
    })
    win.setIgnoreMouseEvents(false)
  }

  moveDrag(id) {
    const win = this.getPetWindow(id)
    const drag = this.dragStates.get(id)
    if (!win || !drag) return
    const cursor = screen.getCursorScreenPoint()
    const nextX = Math.round(drag.winX + (cursor.x - drag.cursorX))
    const nextY = Math.round(drag.winY + (cursor.y - drag.cursorY))
    win.setBounds({ x: nextX, y: nextY, width: drag.width, height: drag.height })
  }

  endDrag(id) {
    const win = this.getPetWindow(id)
    const hadDrag = this.dragStates.has(id)
    this.dragStates.delete(id)
    if (!win || !hadDrag) return
    const [x, y] = win.getPosition()
    this._rememberPosition(id, x, y)
  }

  showContextMenu(id) {
    const win = this.getPetWindow(id)
    if (!win) return
    const settings = this.settingsStore.get()
    const charCfg = settings.characters[id]
    const template = []

    const ext = settings.extensions || {}
    let addedExtItem = false
    if (ext.aiChat) {
      template.push(
        {
          label: `和 ${charCfg.name || id} 聊天…`,
          click: () => this.callbacks.onOpenChat?.(id),
        },
        {
          label: '清空对话',
          click: () => this.callbacks.onClearChat?.(id),
        }
      )
      addedExtItem = true
    }
    if (ext.ocr) {
      template.push({
        label: '框选识别文字',
        click: () => this.callbacks.onStartOcr?.(id),
      })
      addedExtItem = true
    }
    if (addedExtItem) {
      template.push({ type: 'separator' })
    }

    if (id === 'claudia') {
      template.push({
        label: '查看 Claude 额度',
        click: () => this.callbacks.onQueryQuota?.('claudia'),
      })
      template.push({ type: 'separator' })
    } else if (id === 'gemini') {
      template.push({
        label: '查看 Gemini 额度',
        click: () => this.callbacks.onQueryQuota?.('gemini'),
      })
      template.push({ type: 'separator' })
    } else if (id === 'fish') {
      template.push({
        label: '查余额',
        click: () => this.callbacks.onQueryQuota?.('fish'),
      })
      template.push({ type: 'separator' })
    }

    template.push(
      ...(this.callbacks.getFocusMenuItems?.() || []),
      { type: 'separator' },
      {
        label: '大小',
        submenu: SIZE_PRESETS.map(preset => ({
          label: preset.label,
          type: 'checkbox', // 不用 radio：大小不在预设里时，radio 会自动勾上第一项
          checked: charCfg.scale === preset.scale,
          click: () => this.settingsStore.updateCharacter(id, { scale: preset.scale }),
        })),
      },
      {
        label: '回到默认位置',
        click: () => this.resetPosition(id),
      },
      // 只有带音效的角色才需要静音开关
      ...(this.characters.get(id)?.config?.audioIds?.length
        ? [
            {
              label: '静音此角色',
              type: 'checkbox',
              checked: !charCfg.soundEnabled,
              click: item => this.settingsStore.updateCharacter(id, { soundEnabled: !item.checked }),
            },
          ]
        : []),
      {
        label: '隐藏此角色',
        click: () => {
          this.settingsStore.updateCharacter(id, { visible: false })
        },
      },
      { type: 'separator' },
      {
        label: '打开控制面板',
        click: () => this.callbacks.onOpenPanel?.(),
      },
      {
        label: '退出全部',
        click: () => this.callbacks.onQuitAll?.(),
      }
    )

    const menu = Menu.buildFromTemplate(template)
    menu.popup({ window: win })
  }

  playClipOnPet(id, clip) {
    if (!this.isValidClip(id, clip)) return false
    const settings = this.settingsStore.get()
    if (!settings.characters[id].visible || settings.general.dnd) {
      // 如果角色当前隐藏或处于勿扰模式，预览动作时自动显示该角色
      this.settingsStore.updateCharacter(id, { visible: true })
    }
    this.sendToPet(id, 'pet:play-clip', { clip })
    return true
  }

  destroyAll() {
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) {
        win.destroy()
      }
    }
    this.windows.clear()
    this.dragStates.clear()
  }
}

module.exports = {
  BASE_SIZE,
  StageManager,
}
