'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const EventEmitter = require('events')
const { net, safeStorage } = require('electron')
const { DEFAULT_BALANCE_THRESHOLDS } = require('./settings')

const APPDATA_DIR = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
const DSH_BRIDGE_DIR = path.join(APPDATA_DIR, 'dsh-pet-bridge')
// 旧版小肥鱼卸载前复制到 pet3\data 的余额缓存；还没复制时回退读旧版位置
const LEGACY_BALANCE_CACHE_PATH = [
  path.join(__dirname, '..', 'data', 'legacy-balance-cache.json'),
  path.join(APPDATA_DIR, 'dsh-pet-standalone-webm-chat', 'balance_cache.json'),
].find(p => fs.existsSync(p)) || path.join(__dirname, '..', 'data', 'legacy-balance-cache.json')
const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance'

const DSH_POLL_MS = 500
const DSH_STALE_SEC = 120
const BALANCE_TIMEOUT_MS = 15000
const MAX_READ_BYTES_PER_TICK = 512 * 1024

function isBridgeLogFile(name) {
  if (typeof name !== 'string') return false
  return name === 'dsh.jsonl' || (name.startsWith('dsh-') && name.endsWith('.jsonl'))
}

function poseForTool(toolName) {
  const name = String(toolName || '').trim().toLowerCase()
  if (!name) return 'thinking'

  if (/(?:read|view|glob|list|ls\b|cat\b|head\b|tail\b|inspect|open_file|get_file|notebookread)/i.test(name)) {
    return 'reading'
  }
  if (/(?:write|edit|multiedit|replace|patch|create_file|save|notebookedit|insert|delete_file)/i.test(name)) {
    return 'writing'
  }
  if (/(?:grep|search|find|web_?search|web_?fetch|fetch|ripgrep|lookup|browse|query)/i.test(name)) {
    return 'searching'
  }
  if (/(?:bash|shell|terminal|exec|run|command|cmd|powershell|pwsh|python|node|npm|test|build|compile)/i.test(name)) {
    return 'running'
  }
  if (/(?:ask|question|prompt_user|confirm)/i.test(name)) {
    return 'asking'
  }
  return 'thinking'
}

function formatCacheTime(tsMs) {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '未知时间'
  const d = new Date(tsMs)
  const p = n => String(n).padStart(2, '0')
  const now = new Date()
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  if (sameDay) {
    return `${p(d.getHours())}:${p(d.getMinutes())}`
  }
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function currencySymbol(currency) {
  const c = String(currency || 'CNY').toUpperCase()
  if (c === 'CNY' || c === 'RMB') return '¥'
  if (c === 'USD') return '$'
  return `${c} `
}

function formatMoney(amount, currency = 'CNY') {
  if (!Number.isFinite(amount)) return '未知'
  return `${currencySymbol(currency)}${amount.toFixed(2)}`
}

function computeBalanceTier(total, isAvailable, thresholds = DEFAULT_BALANCE_THRESHOLDS) {
  const t = thresholds || DEFAULT_BALANCE_THRESHOLDS
  if (!isAvailable || !Number.isFinite(total) || total <= 0) {
    return { pose: 'quota_broke', label: '分文不剩', low: true }
  }
  if (total >= Number(t.full ?? 50)) {
    return { pose: 'quota_full', label: '钱袋满溢', low: false }
  }
  if (total >= Number(t.jingle ?? 20)) {
    return { pose: 'quota_jingle', label: '金袋叮当', low: false }
  }
  if (total >= Number(t.normal ?? 10)) {
    return { pose: 'quota_normal', label: '钱袋如常', low: false }
  }
  if (total >= Number(t.count ?? 3)) {
    return { pose: 'quota_count', label: '数金皱眉', low: false }
  }
  return { pose: 'quota_empty', label: '袋空如洗', low: true }
}

class FishSource extends EventEmitter {
  constructor(settingsStore) {
    super()
    this.settingsStore = settingsStore
    this.started = false
    this.dshTimer = null
    this.balanceTimer = null
    this.startupBalanceTimer = null

    // filePath -> { offset, remainder }
    this.fileCursors = new Map()
    this.initializedFiles = false

    this.dsh = {
      bridgeDir: DSH_BRIDGE_DIR,
      dirExists: false,
      fileCount: 0,
      active: false,
      pose: 'idle',
      lastEvent: '',
      lastTool: '',
      lastEventTs: null,
      lastEventAtMs: 0,
    }

    this.balance = {
      busy: false,
      hasApiKey: false,
      encryptionAvailable: false,
      source: 'none', // 'api' | 'legacy-cache' | 'none'
      ok: false,
      isAvailable: false,
      currency: 'CNY',
      total: null,
      granted: null,
      toppedUp: null,
      formatted: '',
      tierPose: 'quota_normal',
      tierLabel: '',
      low: false,
      note: '',
      error: '',
      checkedAt: null,
      cacheTsMs: null,
      legacyCachePath: LEGACY_BALANCE_CACHE_PATH,
    }
  }

  start() {
    if (this.started) return
    this.started = true

    this._refreshKeyFlags()
    this._initBridgeOffsets()
    this._loadLegacyCacheIfNoKey()

    this.dshTimer = setInterval(() => this._pollDshBridge(), DSH_POLL_MS)
    this._rescheduleBalanceTimer()

    this.startupBalanceTimer = setTimeout(() => {
      if (!this.started) return
      if (this._hasEncryptedKey()) {
        this.queryBalance(false)
      } else {
        this._loadLegacyCacheIfNoKey()
      }
    }, 4500)
  }

  stop() {
    this.started = false
    clearInterval(this.dshTimer)
    clearInterval(this.balanceTimer)
    clearTimeout(this.startupBalanceTimer)
    this.dshTimer = null
    this.balanceTimer = null
    this.startupBalanceTimer = null
  }

  onSettingsChanged(nextSettings, prevSettings) {
    this._refreshKeyFlags()
    const prevMin = prevSettings?.deepseek?.pollIntervalMin
    const nextMin = nextSettings?.deepseek?.pollIntervalMin
    if (prevMin !== nextMin && this.started) {
      this._rescheduleBalanceTimer()
    }

    // 阈值改动后同步刷新档位显示
    if (Number.isFinite(this.balance.total)) {
      const tier = computeBalanceTier(
        this.balance.total,
        this.balance.isAvailable,
        this._getThresholds()
      )
      this.balance.tierPose = tier.pose
      this.balance.tierLabel = tier.label
      this.balance.low = tier.low
    }
    this.emit('changed')
  }

  _getThresholds() {
    return this.settingsStore?.get()?.deepseek?.balanceThresholds || DEFAULT_BALANCE_THRESHOLDS
  }

  _getPollIntervalMs() {
    const mins = Number(this.settingsStore?.get()?.deepseek?.pollIntervalMin) || 30
    return Math.max(10, Math.min(240, mins)) * 60 * 1000
  }

  _rescheduleBalanceTimer() {
    clearInterval(this.balanceTimer)
    if (!this.started) return
    this.balanceTimer = setInterval(() => {
      if (this.started && this._hasEncryptedKey()) {
        this.queryBalance(false)
      }
    }, this._getPollIntervalMs())
  }

  _isEncryptionAvailable() {
    try {
      return Boolean(safeStorage && safeStorage.isEncryptionAvailable())
    } catch {
      return false
    }
  }

  _hasEncryptedKey() {
    return Boolean(this.settingsStore && this.settingsStore.getDeepSeekEncryptedKey())
  }

  _refreshKeyFlags() {
    this.balance.encryptionAvailable = this._isEncryptionAvailable()
    this.balance.hasApiKey = this._hasEncryptedKey()
  }

  _getDecryptedApiKey() {
    const enc = this.settingsStore?.getDeepSeekEncryptedKey()
    if (!enc) return null
    if (!this._isEncryptionAvailable()) return null
    try {
      const buf = Buffer.from(enc, 'base64')
      const plain = safeStorage.decryptString(buf)
      return plain ? plain.trim() : null
    } catch {
      return null
    }
  }

  saveApiKey(plainKey) {
    const trimmed = typeof plainKey === 'string' ? plainKey.trim() : ''
    if (!trimmed) {
      return { ok: false, error: '请输入有效的 DeepSeek API Key' }
    }
    if (trimmed.length > 512) {
      return { ok: false, error: 'API Key 长度超出限制' }
    }
    if (!this._isEncryptionAvailable()) {
      this._refreshKeyFlags()
      return { ok: false, error: '系统 safeStorage 安全加密不可用，已拒绝保存 API Key' }
    }
    try {
      const cipherBuf = safeStorage.encryptString(trimmed)
      const base64 = cipherBuf.toString('base64')
      this.settingsStore.setDeepSeekEncryptedKey(base64)
      this._refreshKeyFlags()
      this.balance.error = ''
      this.emit('changed')
      return { ok: true }
    } catch {
      return { ok: false, error: '加密保存 API Key 失败' }
    }
  }

  clearApiKey() {
    this.settingsStore.setDeepSeekEncryptedKey('')
    this._refreshKeyFlags()
    this.balance.source = 'none'
    this.balance.ok = false
    this.balance.total = null
    this.balance.granted = null
    this.balance.toppedUp = null
    this.balance.formatted = ''
    this.balance.note = ''
    this.balance.error = ''
    this.balance.checkedAt = null
    this._loadLegacyCacheIfNoKey()
    this.emit('changed')
    return { ok: true }
  }

  getSnapshot() {
    this._refreshKeyFlags()
    const connected = this.dsh.dirExists || this.balance.ok
    let statusText = '未连接'
    if (this.dsh.active) {
      statusText = `DSH 工作中 (${this.dsh.pose})`
    } else if (this.balance.ok && this.balance.formatted) {
      statusText = `余额 ${this.balance.formatted}`
    } else if (this.dsh.dirExists) {
      statusText = 'DSH 待机中'
    } else if (this.balance.hasApiKey) {
      statusText = '已设置 Key'
    }

    return {
      connected,
      statusText,
      dsh: {
        bridgeDir: this.dsh.bridgeDir,
        dirExists: this.dsh.dirExists,
        fileCount: this.dsh.fileCount,
        active: this.dsh.active,
        pose: this.dsh.pose,
        lastEvent: this.dsh.lastEvent,
        lastTool: this.dsh.lastTool,
        lastEventTs: this.dsh.lastEventTs,
      },
      balance: {
        busy: this.balance.busy,
        hasApiKey: this.balance.hasApiKey,
        encryptionAvailable: this.balance.encryptionAvailable,
        source: this.balance.source,
        ok: this.balance.ok,
        isAvailable: this.balance.isAvailable,
        currency: this.balance.currency,
        total: this.balance.total,
        granted: this.balance.granted,
        toppedUp: this.balance.toppedUp,
        formatted: this.balance.formatted,
        tierPose: this.balance.tierPose,
        tierLabel: this.balance.tierLabel,
        low: this.balance.low,
        note: this.balance.note,
        error: this.balance.error,
        checkedAt: this.balance.checkedAt,
        cacheTsMs: this.balance.cacheTsMs,
      },
    }
  }

  // ---- A1: DeepSeek Harness bridge JSONL 增量读取 ----
  _listBridgeFiles() {
    let entries = []
    try {
      entries = fs.readdirSync(DSH_BRIDGE_DIR, { withFileTypes: true })
    } catch {
      return { exists: false, files: [] }
    }
    const files = []
    for (const entry of entries) {
      if (entry.isFile() && isBridgeLogFile(entry.name)) {
        files.push(path.join(DSH_BRIDGE_DIR, entry.name))
      }
    }
    return { exists: true, files }
  }

  _initBridgeOffsets() {
    this.fileCursors.clear()
    const { exists, files } = this._listBridgeFiles()
    this.dsh.dirExists = exists
    this.dsh.fileCount = files.length
    for (const fp of files) {
      try {
        const stat = fs.statSync(fp)
        // 启动时从文件末尾开始，不回放历史
        this.fileCursors.set(fp, { offset: stat.size, remainder: '' })
      } catch {
        // 忽略瞬间不可读
      }
    }
    this.initializedFiles = true
  }

  _pollDshBridge() {
    if (!this.initializedFiles) {
      this._initBridgeOffsets()
      return
    }

    const { exists, files } = this._listBridgeFiles()
    let metaChanged = exists !== this.dsh.dirExists || files.length !== this.dsh.fileCount
    this.dsh.dirExists = exists
    this.dsh.fileCount = files.length

    const activeFileSet = new Set(files)
    for (const tracked of Array.from(this.fileCursors.keys())) {
      if (!activeFileSet.has(tracked)) {
        this.fileCursors.delete(tracked)
      }
    }

    const newRecords = []

    for (const fp of files) {
      let stat = null
      try {
        stat = fs.statSync(fp)
      } catch {
        continue
      }

      let cursor = this.fileCursors.get(fp)
      if (!cursor) {
        // 运行期间新创建的 dsh-*.jsonl 从头读取
        cursor = { offset: 0, remainder: '' }
        this.fileCursors.set(fp, cursor)
      }

      if (stat.size < cursor.offset) {
        // 日志轮转或截断，从头读
        cursor.offset = 0
        cursor.remainder = ''
      }

      if (stat.size > cursor.offset) {
        const toRead = Math.min(stat.size - cursor.offset, MAX_READ_BYTES_PER_TICK)
        let fd = null
        try {
          fd = fs.openSync(fp, 'r')
          const buf = Buffer.allocUnsafe(toRead)
          const bytesRead = fs.readSync(fd, buf, 0, toRead, cursor.offset)
          cursor.offset += bytesRead
          if (bytesRead > 0) {
            const text = cursor.remainder + buf.subarray(0, bytesRead).toString('utf8')
            const lines = text.split(/\r?\n/)
            cursor.remainder = lines.pop() || ''
            // 若余留行异常过大，丢弃防止内存增长
            if (cursor.remainder.length > 65536) cursor.remainder = ''

            for (const rawLine of lines) {
              const trimmed = rawLine.trim()
              if (!trimmed) continue
              try {
                const parsed = JSON.parse(trimmed)
                if (parsed && typeof parsed === 'object') {
                  newRecords.push(parsed)
                }
              } catch {
                // 忽略残缺或非法 JSON 行
              }
            }
          }
        } catch {
          // 忽略单次读冲突
        } finally {
          if (fd !== null) {
            try {
              fs.closeSync(fd)
            } catch {
              // 忽略
            }
          }
        }
      }
    }

    if (newRecords.length > 1) {
      newRecords.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0))
    }

    let stateChanged = false
    for (const rec of newRecords) {
      if (this._processDshRecord(rec)) {
        stateChanged = true
      }
    }

    // 超过 2 分钟没有新事件视为空闲
    if (this.dsh.active && this.dsh.lastEventAtMs > 0) {
      const idleSec = (Date.now() - this.dsh.lastEventAtMs) / 1000
      if (idleSec > DSH_STALE_SEC) {
        this.dsh.active = false
        this.dsh.pose = 'idle'
        this.dsh.lastEvent = 'Timeout'
        this.dsh.lastTool = ''
        stateChanged = true
        this.emit('state', {
          pose: 'idle',
          event: 'Timeout',
          tool: '',
          ts: Math.floor(Date.now() / 1000),
        })
      }
    }

    if (metaChanged || stateChanged) {
      this.emit('changed')
    }
  }

  _processDshRecord(rec) {
    const ev = typeof rec.event === 'string' ? rec.event.trim() : ''
    if (!ev) return false

    // 忽略诊断与模型权限检查类记录
    if (ev === 'bridge/diagnostic' || ev === 'model_access' || ev.startsWith('bridge/')) {
      return false
    }

    const nowMs = Date.now()
    const tsSec = Number.isFinite(Number(rec.ts)) && Number(rec.ts) > 0
      ? Number(rec.ts)
      : Math.floor(nowMs / 1000)

    const toolName =
      typeof rec.tool === 'string'
        ? rec.tool
        : typeof rec.toolName === 'string'
          ? rec.toolName
          : typeof rec.name === 'string'
            ? rec.name
            : ''

    let mappedPose = null
    let nextActive = this.dsh.active

    if (ev === 'user/message') {
      mappedPose = 'listening'
      nextActive = true
    } else if (ev === 'tool/call') {
      mappedPose = poseForTool(toolName)
      nextActive = true
    } else if (ev === 'tool/result' || ev === 'llm/retry') {
      mappedPose = 'thinking'
      nextActive = true
    } else if (ev === 'AgentStatus') {
      const st = String(rec.state || rec.status || '').trim().toLowerCase()
      if (st === 'working' || st === 'running' || st === 'busy') {
        mappedPose = 'thinking'
        nextActive = true
      } else if (st === 'idle' || st === 'done' || st === 'completed') {
        if (this.dsh.active) {
          mappedPose = 'happy'
          nextActive = false
        } else {
          return false
        }
      } else {
        return false
      }
    } else if (ev === 'execution/failed' || ev === 'llm_error' || ev === 'agent/request-error') {
      mappedPose = 'oops'
      nextActive = false
    } else if (ev === 'question/requested') {
      mappedPose = 'asking'
      nextActive = true
    } else if (ev === 'question/resolved' || ev === 'interaction/resolved') {
      mappedPose = 'happy'
      nextActive = false
    } else {
      return false
    }

    this.dsh.active = nextActive
    this.dsh.pose = nextActive ? mappedPose : 'idle'
    this.dsh.lastEvent = ev
    this.dsh.lastTool = toolName
    this.dsh.lastEventTs = tsSec
    this.dsh.lastEventAtMs = nowMs

    this.emit('state', {
      pose: mappedPose,
      event: ev,
      tool: toolName,
      ts: tsSec,
    })
    return true
  }

  // ---- A2: 旧版余额缓存（只读过渡方案） ----
  _loadLegacyCacheIfNoKey() {
    if (this._hasEncryptedKey()) return false
    let raw = ''
    try {
      if (!fs.existsSync(LEGACY_BALANCE_CACHE_PATH)) return false
      raw = fs.readFileSync(LEGACY_BALANCE_CACHE_PATH, 'utf8')
    } catch {
      return false
    }

    let parsed = null
    try {
      parsed = JSON.parse(raw)
    } catch {
      return false
    }
    if (!parsed || typeof parsed !== 'object') return false

    const info = parsed.info && typeof parsed.info === 'object' ? parsed.info : {}
    let total = Number(info.total ?? info.total_balance)
    if (!Number.isFinite(total) && typeof parsed.text === 'string') {
      const m = parsed.text.match(/[¥￥$]\s*(\d+(?:\.\d+)?)/)
      if (m) total = parseFloat(m[1])
    }
    if (!Number.isFinite(total)) return false

    const currency = typeof info.currency === 'string' && info.currency ? info.currency : 'CNY'
    const granted = Number.isFinite(Number(info.granted ?? info.granted_balance))
      ? Number(info.granted ?? info.granted_balance)
      : null
    const toppedUp = Number.isFinite(Number(info.topped_up ?? info.topped_up_balance))
      ? Number(info.topped_up ?? info.topped_up_balance)
      : null
    const rawTs = Number(parsed.ts)
    const cacheTsMs = Number.isFinite(rawTs) && rawTs > 0 ? (rawTs > 1e12 ? rawTs : rawTs * 1000) : null
    const isAvailable = info.is_available !== undefined ? Boolean(info.is_available) : total > 0

    const tier = computeBalanceTier(total, isAvailable, this._getThresholds())
    const timeNote = `来自旧版缓存（${formatCacheTime(cacheTsMs)}）`

    this.balance.source = 'legacy-cache'
    this.balance.ok = true
    this.balance.isAvailable = isAvailable
    this.balance.currency = currency
    this.balance.total = total
    this.balance.granted = granted
    this.balance.toppedUp = toppedUp
    this.balance.formatted = formatMoney(total, currency)
    this.balance.tierPose = tier.pose
    this.balance.tierLabel = tier.label
    this.balance.low = tier.low
    this.balance.note = timeNote
    this.balance.error = ''
    this.balance.checkedAt = Date.now()
    this.balance.cacheTsMs = cacheTsMs
    return true
  }

  // ---- A2: DeepSeek API 余额查询 ----
  async queryBalance(manual = false) {
    if (this.balance.busy) return this.getSnapshot().balance
    this._refreshKeyFlags()

    if (!this._hasEncryptedKey()) {
      const loaded = this._loadLegacyCacheIfNoKey()
      this.emit('changed')
      if (loaded) {
        const result = {
          ok: true,
          manual,
          fromLegacyCache: true,
          total: this.balance.total,
          isAvailable: this.balance.isAvailable,
          pose: this.balance.tierPose,
          summary: `DeepSeek 余额 ${this.balance.formatted}（${this.balance.note}）`,
        }
        this.emit('balance-result', result)
        return result
      }
      const noKeyRes = {
        ok: false,
        manual,
        pose: 'surprised',
        summary: '还没有设置 DeepSeek API Key 呢，请先在控制面板「连接」页填写～',
      }
      if (manual) this.emit('balance-result', noKeyRes)
      return noKeyRes
    }

    const apiKey = this._getDecryptedApiKey()
    if (!apiKey) {
      const errMsg = '无法解密本地保存的 DeepSeek API Key，请重新输入保存'
      this.balance.ok = false
      this.balance.error = errMsg
      this.emit('changed')
      const failRes = { ok: false, manual, pose: 'surprised', summary: errMsg }
      this.emit('balance-result', failRes)
      return failRes
    }

    this.balance.busy = true
    this.balance.error = ''
    if (manual) this.emit('balance-loading')
    this.emit('changed')

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), BALANCE_TIMEOUT_MS)

    try {
      const resp = await net.fetch(DEEPSEEK_BALANCE_URL, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      })

      if (!resp.ok) {
        let errMsg = `DeepSeek 余额查询失败（HTTP ${resp.status}）`
        if (resp.status === 401 || resp.status === 403) {
          errMsg = 'DeepSeek API Key 无效或已失效，请在连接页重新设置'
        } else if (resp.status === 429) {
          errMsg = 'DeepSeek 接口请求过于频繁，请稍后再试'
        } else if (resp.status >= 500) {
          errMsg = 'DeepSeek 服务暂时异常，请稍后再试'
        }
        this.balance.ok = false
        this.balance.error = errMsg
        this.balance.checkedAt = Date.now()
        const failRes = { ok: false, manual, pose: 'surprised', summary: errMsg }
        this.emit('balance-result', failRes)
        return failRes
      }

      let data = null
      try {
        data = await resp.json()
      } catch {
        const errMsg = 'DeepSeek 返回的余额数据格式异常'
        this.balance.ok = false
        this.balance.error = errMsg
        this.balance.checkedAt = Date.now()
        const failRes = { ok: false, manual, pose: 'surprised', summary: errMsg }
        this.emit('balance-result', failRes)
        return failRes
      }

      const infos = Array.isArray(data?.balance_infos) ? data.balance_infos : []
      const picked = infos.find(x => String(x?.currency || '').toUpperCase() === 'CNY') || infos[0] || null
      const currency = picked?.currency || 'CNY'
      const total = picked ? parseFloat(picked.total_balance) : 0
      const granted = picked ? parseFloat(picked.granted_balance) : null
      const toppedUp = picked ? parseFloat(picked.topped_up_balance) : null
      const isAvailable = Boolean(data?.is_available) && Number.isFinite(total)

      const safeTotal = Number.isFinite(total) ? total : 0
      const tier = computeBalanceTier(safeTotal, isAvailable, this._getThresholds())
      const formatted = formatMoney(safeTotal, currency)

      this.balance.source = 'api'
      this.balance.ok = true
      this.balance.isAvailable = isAvailable
      this.balance.currency = currency
      this.balance.total = safeTotal
      this.balance.granted = Number.isFinite(granted) ? granted : null
      this.balance.toppedUp = Number.isFinite(toppedUp) ? toppedUp : null
      this.balance.formatted = formatted
      this.balance.tierPose = tier.pose
      this.balance.tierLabel = tier.label
      this.balance.low = tier.low
      this.balance.note = isAvailable ? '实时余额' : '余额不可用'
      this.balance.error = ''
      this.balance.checkedAt = Date.now()
      this.balance.cacheTsMs = null

      const result = {
        ok: true,
        manual,
        fromLegacyCache: false,
        total: safeTotal,
        currency,
        isAvailable,
        pose: tier.pose,
        low: tier.low,
        summary: `DeepSeek 余额 ${formatted}`,
      }
      this.emit('balance-result', result)
      return result
    } catch (err) {
      const isTimeout = err && (err.name === 'AbortError' || /abort/i.test(String(err.message)))
      const errMsg = isTimeout
        ? '查询 DeepSeek 余额超时（15秒），请检查网络'
        : '无法连接 DeepSeek 接口，请检查网络或代理设置'
      // 安全约束：绝不将 Key 或完整响应写入日志
      console.warn('[pet3:fish-source] DeepSeek 余额查询失败:', isTimeout ? 'timeout' : 'network_error')
      this.balance.ok = false
      this.balance.error = errMsg
      this.balance.checkedAt = Date.now()
      const failRes = { ok: false, manual, pose: 'surprised', summary: errMsg }
      this.emit('balance-result', failRes)
      return failRes
    } finally {
      clearTimeout(timeoutId)
      this.balance.busy = false
      this.emit('changed')
    }
  }

  checkConnections() {
    this._pollDshBridge()
    if (this._hasEncryptedKey()) {
      this.queryBalance(false)
    } else {
      this._loadLegacyCacheIfNoKey()
      this.emit('changed')
    }
  }
}

module.exports = {
  DSH_BRIDGE_DIR,
  LEGACY_BALANCE_CACHE_PATH,
  poseForTool,
  computeBalanceTier,
  FishSource,
}
