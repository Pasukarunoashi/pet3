'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const EventEmitter = require('events')
const { execFile } = require('child_process')
const { parseAgyUsage } = require('./usage-parser')
const { FishSource } = require('./fish-source')
const { AGY_EXE, displayPath } = require('./cli-paths')
const { findPidsByName, getCommandLine } = require('./win-process')
const { isAntigravityWorking, ANTIGRAVITY_DIR } = require('./antigravity-source')

const CLAUDE_STATE_PATH = path.join(os.homedir(), '.claudia', 'state', 'claude-state.json')
const CLAUDE_QUOTA_PATH = path.join(os.homedir(), '.claudia', 'state', 'claude-quota.json')
const TASKLIST_EXE = 'tasklist.exe'

const CLAUDE_POLL_MS = 500
const CLAUDE_QUOTA_POLL_MS = 2500
const CLAUDE_STALE_SEC = 120
const AGY_PROC_POLL_MS = 5000
const ANTIGRAVITY_POLL_MS = 2500
const AGY_USAGE_INTERVAL_MS = 5 * 60 * 1000
// agy 的查询和维护类子命令：跑这些不算「派活给 Gemini」
const AGY_TOOL_SUBCOMMANDS = new Set(['usage', 'models', 'update', 'install', 'changelog', 'mcp', 'plugin', 'plugins',
  'conversations', 'agent', 'agents', 'help', 'acp', 'mic-serve', 'remote-control', '--version', '--help', '-h'])

function classifyAgyCommandLine(commandLine) {
  const args = String(commandLine || '').trim().replace(/^\s*"[^"]*"\s*|^\s*\S+\s*/, '')
  const first = (args.match(/^(\S+)/) || [])[1] || ''
  return AGY_TOOL_SUBCOMMANDS.has(first.toLowerCase()) ? 'tool' : 'task'
}

class SourcesManager extends EventEmitter {
  constructor(settingsStore = null) {
    super()
    this.settingsStore = settingsStore
    this.started = false
    this.timers = []

    this.claude = {
      statePath: CLAUDE_STATE_PATH,
      quotaPath: CLAUDE_QUOTA_PATH,
      connected: false,
      fileExists: false,
      lastStateTs: null,
      lastFileMtimeMs: null,
      active: false,
      state: { pose: 'idle', event: '', tool: '', ts: null },
      quota: null,
      quotaUpdatedAt: null,
      lastQuotaRaw: '',
    }
    // 上次读到的状态文件内容；文件没变时不重复读盘
    this.claudeFileCache = { key: '', data: null }
    this.claudeQuotaKey = ''

    // Antigravity 桌面版（和 agy 命令行分开算：它在干活不等于 Claude 派了活）
    this.antigravity = { installed: false, working: false }

    this.agy = {
      exePath: AGY_EXE,
      exeExists: false,
      running: false,
      usageBusy: false,
      ignoreProcUntil: 0,
      lastUsageCheckMs: 0,
      usage: null,
      procCheckedAt: null,
    }
    this.ownAgyPids = new Set()
    this.agyPidKind = new Map()

    this.fishSource = new FishSource(settingsStore)
    this.fishSource.on('changed', () => this._emitSourcesChanged())
    this.fishSource.on('state', payload => this.emit('fish-state', payload))
    this.fishSource.on('balance-loading', () => this.emit('fish-balance-loading'))
    this.fishSource.on('balance-result', res => this.emit('fish-balance-result', res))
  }

  markOwnAgyPid(pid) {
    const num = Number(pid)
    if (!Number.isFinite(num) || num <= 0) return
    this.ownAgyPids.add(num)
    this.agyPidKind.set(num, 'tool')
  }

  unmarkOwnAgyPid(pid) {
    const num = Number(pid)
    if (!Number.isFinite(num) || num <= 0) return
    const t = setTimeout(() => {
      this.ownAgyPids.delete(num)
    }, 2000)
    if (typeof t.unref === 'function') t.unref()
  }

  onSettingsChanged(nextSettings, prevSettings) {
    this.fishSource.onSettingsChanged(nextSettings, prevSettings)
  }

  isCharacterBusyExternal(id) {
    if (id === 'claudia') return Boolean(this.claude.active)
    if (id === 'gemini') return this.isGeminiWorking()
    if (id === 'fish') return Boolean(this.fishSource.dsh.active)
    return false
  }

  isGeminiWorking() {
    return this.agy.running || this.antigravity.working
  }

  saveFishApiKey(plainKey) {
    return this.fishSource.saveApiKey(plainKey)
  }

  clearFishApiKey() {
    return this.fishSource.clearApiKey()
  }

  queryFishBalance(manual = false) {
    return this.fishSource.queryBalance(manual)
  }

  start() {
    if (this.started) return
    this.started = true

    this._checkAgyExeExists()
    this._pollClaudeState()
    this._pollClaudeQuota()
    this._pollAgyProcess()
    this._pollAntigravity()

    this.timers.push(setInterval(() => this._pollClaudeState(), CLAUDE_POLL_MS))
    this.timers.push(setInterval(() => this._pollClaudeQuota(), CLAUDE_QUOTA_POLL_MS))
    this.timers.push(setInterval(() => this._pollAgyProcess(), AGY_PROC_POLL_MS))
    this.timers.push(setInterval(() => this._pollAntigravity(), ANTIGRAVITY_POLL_MS))

    // 启动后稍等 4 秒自动查一次 agy 额度，之后最多每 5 分钟自动查一次
    const startupTimer = setTimeout(() => {
      if (this.started && this._checkAgyExeExists()) {
        this.queryAgyUsage(false)
      }
    }, 4000)
    this.timers.push(startupTimer)

    this.timers.push(
      setInterval(() => {
        if (this._checkAgyExeExists()) {
          this.queryAgyUsage(false)
        }
      }, AGY_USAGE_INTERVAL_MS)
    )

    this.fishSource.start()
  }

  stop() {
    this.started = false
    for (const t of this.timers) {
      clearTimeout(t)
      clearInterval(t)
    }
    this.timers = []
    this.fishSource.stop()
  }

  getSnapshot() {
    return {
      claudia: {
        connected: this.claude.connected,
        fileExists: this.claude.fileExists,
        statePath: this.claude.statePath,
        lastStateTs: this.claude.lastStateTs,
        lastFileMtimeMs: this.claude.lastFileMtimeMs,
        active: this.claude.active,
        state: this.claude.state,
        quota: this.claude.quota,
        quotaUpdatedAt: this.claude.quotaUpdatedAt,
      },
      gemini: {
        exePath: displayPath(this.agy.exePath),
        exeExists: this.agy.exeExists,
        running: this.isGeminiWorking(),
        antigravity: { ...this.antigravity },
        usageBusy: this.agy.usageBusy,
        lastUsageCheckMs: this.agy.lastUsageCheckMs || null,
        usage: this.agy.usage,
        procCheckedAt: this.agy.procCheckedAt,
      },
      fish: this.fishSource.getSnapshot(),
    }
  }

  _emitSourcesChanged() {
    this.emit('sources-changed', this.getSnapshot())
  }

  _checkAgyExeExists() {
    let exists = false
    try {
      exists = fs.existsSync(AGY_EXE)
    } catch {
      exists = false
    }
    if (exists !== this.agy.exeExists) {
      this.agy.exeExists = exists
      this._emitSourcesChanged()
    }
    return exists
  }

  _pollClaudeState() {
    let stat = null
    try {
      stat = fs.statSync(CLAUDE_STATE_PATH)
    } catch {
      this.claudeFileCache = { key: '', data: null }
      if (this.claude.fileExists || this.claude.connected || this.claude.active) {
        this.claude.fileExists = false
        this.claude.connected = false
        if (this.claude.active) {
          this.claude.active = false
          this.claude.state = { pose: 'idle', event: '', tool: '', ts: null }
          this.emit('claudia-state', { pose: 'idle', event: 'Missing', tool: '', ts: Math.floor(Date.now() / 1000) })
        }
        this._emitSourcesChanged()
      }
      return
    }

    const wasFileExists = this.claude.fileExists
    const mtimeMs = stat.mtimeMs
    this.claude.fileExists = true
    this.claude.connected = true

    const cacheKey = `${mtimeMs}:${stat.size}`
    if (this.claudeFileCache.key !== cacheKey) {
      try {
        this.claudeFileCache = { key: cacheKey, data: JSON.parse(fs.readFileSync(CLAUDE_STATE_PATH, 'utf8')) }
      } catch {
        // 文件可能正在写入，下一轮再读
        return
      }
    }
    const { data } = this.claudeFileCache
    if (!data || typeof data !== 'object') return

    const nowSec = Date.now() / 1000
    const ts = Number(data.ts)
    const effectiveTs = Number.isFinite(ts) && ts > 0 ? ts : Math.floor(mtimeMs / 1000)
    const pose = typeof data.pose === 'string' && data.pose.trim() ? data.pose.trim() : 'idle'
    const isFresh = nowSec - effectiveTs <= CLAUDE_STALE_SEC

    let changed = !wasFileExists || this.claude.lastFileMtimeMs !== mtimeMs
    this.claude.lastFileMtimeMs = mtimeMs

    if (isFresh) {
      const isNewEvent = this.claude.lastStateTs !== effectiveTs || !this.claude.active
      this.claude.lastStateTs = effectiveTs
      this.claude.state = {
        pose,
        event: typeof data.event === 'string' ? data.event : '',
        tool: typeof data.tool === 'string' ? data.tool : '',
        ts: effectiveTs,
      }
      this.claude.active = pose !== 'idle'
      if (isNewEvent) {
        changed = true
        this.emit('claudia-state', { ...this.claude.state })
      }
    } else if (this.claude.active) {
      // 超过 2 分钟没更新视为空闲
      this.claude.active = false
      this.claude.lastStateTs = effectiveTs
      this.claude.state = { pose: 'idle', event: 'Timeout', tool: '', ts: effectiveTs }
      changed = true
      this.emit('claudia-state', { pose: 'idle', event: 'Timeout', tool: '', ts: Math.floor(nowSec) })
    } else if (this.claude.lastStateTs !== effectiveTs) {
      this.claude.lastStateTs = effectiveTs
      changed = true
    }

    if (changed) {
      this._emitSourcesChanged()
    }
  }

  _pollClaudeQuota() {
    let raw = ''
    let mtimeMs = null
    try {
      const stat = fs.statSync(CLAUDE_QUOTA_PATH)
      mtimeMs = stat.mtimeMs
      const cacheKey = `${mtimeMs}:${stat.size}`
      if (cacheKey === this.claudeQuotaKey) return
      raw = fs.readFileSync(CLAUDE_QUOTA_PATH, 'utf8')
      JSON.parse(raw)
      this.claudeQuotaKey = cacheKey
    } catch (err) {
      if (err instanceof SyntaxError) return // 正在写入，下一轮再读
      this.claudeQuotaKey = ''
      if (this.claude.quota !== null) {
        this.claude.quota = null
        this.claude.quotaUpdatedAt = null
        this.claude.lastQuotaRaw = ''
        this._emitSourcesChanged()
      }
      return
    }

    if (raw === this.claude.lastQuotaRaw) return
    let parsed = null
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return

    const bars = Array.isArray(parsed.bars)
      ? parsed.bars
          .filter(b => b && typeof b === 'object')
          .map(b => ({
            label: String(b.label || ''),
            left: Number.isFinite(Number(b.left)) ? Math.max(0, Math.min(1, Number(b.left))) : null,
            reset: Number.isFinite(Number(b.reset)) ? Number(b.reset) : null,
          }))
      : []

    this.claude.lastQuotaRaw = raw
    this.claude.quotaUpdatedAt = mtimeMs
    this.claude.quota = {
      text: typeof parsed.text === 'string' ? parsed.text : '',
      low: Boolean(parsed.low),
      bars,
    }

    this.emit('claudia-quota', { ...this.claude.quota, updatedAt: mtimeMs })
    this._emitSourcesChanged()
  }

  queryClaudiaQuota() {
    this._pollClaudeQuota()
    if (!this.claude.quota) {
      const empty = {
        ok: false,
        summary: '未读取到 Claude 额度文件（claude-quota.json）',
        bars: [],
        minLeft: null,
      }
      this.emit('claudia-quota-result', empty)
      return empty
    }
    const lefts = (this.claude.quota.bars || [])
      .map(b => b.left)
      .filter(v => typeof v === 'number' && Number.isFinite(v))
    const minLeft = lefts.length ? Math.min(...lefts) : null
    const parts = (this.claude.quota.bars || [])
      .filter(b => b.label && typeof b.left === 'number')
      .map(b => `${b.label}剩余 ${Math.round(b.left * 100)}%`)
    const summary = parts.length ? parts.join(' ｜ ') : this.claude.quota.text || '已读取 Claude 额度'
    const result = {
      ok: true,
      summary,
      bars: this.claude.quota.bars,
      minLeft: minLeft !== null ? Math.round(minLeft * 100) : null,
      low: this.claude.quota.low,
    }
    this.emit('claudia-quota-result', result)
    return result
  }

  _pollAgyProcess() {
    const pids = findPidsByName('agy.exe')
    if (pids) {
      this._applyAgyPids(pids)
      return
    }
    // 直接查询不可用时的后备：启动 tasklist
    execFile(
      TASKLIST_EXE,
      ['/FI', 'IMAGENAME eq agy.exe', '/FO', 'CSV', '/NH'],
      { timeout: 4000, windowsHide: true, maxBuffer: 256 * 1024, encoding: 'utf8' },
      (error, stdout) => {
        if (error || !this.started) return
        this._applyAgyPids([...String(stdout).matchAll(/^"agy\.exe","(\d+)"/gim)].map(m => Number(m[1])))
      }
    )
  }

  // 只有真正在干活的 agy（agy -p 派任务 / 交互会话）才算「派活给 Gemini」
  _applyAgyPids(pids) {
    this.agy.procCheckedAt = Date.now()
    if (this.agy.usageBusy || Date.now() < this.agy.ignoreProcUntil) return

    for (const pid of [...this.agyPidKind.keys()]) if (!pids.includes(pid)) this.agyPidKind.delete(pid)
    for (const pid of pids) if (this.ownAgyPids.has(pid)) this.agyPidKind.set(pid, 'tool')

    const decide = () => {
      const running = pids.some(pid => this.agyPidKind.get(pid) === 'task')
      if (running === this.agy.running) return
      const wasWorking = this.isGeminiWorking()
      this.agy.running = running
      this._emitGeminiWork(wasWorking)
      this.emit('gemini-process', { running })
      this._emitSourcesChanged()
    }

    const unknown = pids.filter(pid => !this.agyPidKind.has(pid))
    if (!unknown.length) return decide()
    Promise.all(unknown.map(async pid => this.agyPidKind.set(pid, await this._classifyAgyPid(pid)))).then(() => {
      if (this.started) decide()
    })
  }

  _pollAntigravity() {
    const installed = fs.existsSync(ANTIGRAVITY_DIR)
    const working = installed && isAntigravityWorking()
    if (installed === this.antigravity.installed && working === this.antigravity.working) return
    const wasWorking = this.isGeminiWorking()
    this.antigravity = { installed, working }
    this._emitGeminiWork(wasWorking)
    this._emitSourcesChanged()
  }

  // agy 和 Antigravity 任何一边在忙都算她在干活；两边都停了才收工
  _emitGeminiWork(wasWorking) {
    const running = this.isGeminiWorking()
    if (running !== wasWorking) this.emit('gemini-work', { running })
  }

  // 读进程命令行判断 agy 在干什么：'task'（派任务/交互）或 'tool'（查询、维护等子命令）
  async _classifyAgyPid(pid) {
    const direct = getCommandLine(pid)
    if (direct !== null) return classifyAgyCommandLine(direct)
    return new Promise(resolve => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`],
        { timeout: 6000, windowsHide: true, encoding: 'utf8' },
        (error, stdout) => resolve(error ? 'tool' : classifyAgyCommandLine(stdout))
      )
    })
  }

  queryAgyUsage(manual = false) {
    if (this.agy.usageBusy) return
    const now = Date.now()
    if (!manual && this.agy.lastUsageCheckMs && now - this.agy.lastUsageCheckMs < AGY_USAGE_INTERVAL_MS - 5000) {
      return
    }

    this._checkAgyExeExists()
    this.agy.usageBusy = true
    this.agy.lastUsageCheckMs = now
    if (manual) {
      this.emit('gemini-usage-loading')
    }
    this._emitSourcesChanged()

    execFile(
      AGY_EXE,
      ['usage'],
      {
        timeout: 15000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
        // agy 每隔约 15 分钟会顺带另起一个更新检查进程，那个进程不受 windowsHide 约束，会闪出终端窗口
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      },
      (error, stdout, stderr) => {
        this.agy.usageBusy = false
        // 自己查额度启动的 agy.exe 不算「Claude 派活给 Gemini」：结束后再忽略几秒，等它的进程完全退出
        this.agy.ignoreProcUntil = Date.now() + 4000
        const checkedAt = Date.now()
        const combined = [stdout, stderr].filter(Boolean).join('\n')

        let result
        if (error && !combined.trim()) {
          const msg =
            error.code === 'ENOENT'
              ? '找不到 agy.exe 呢…请检查安装路径'
              : error.killed
                ? '查询额度超时啦，稍后再试试～'
                : '查询额度失败了…'
          result = {
            ok: false,
            summary: msg,
            weeklyLeft: null,
            fiveHourLeft: null,
            minLeft: null,
            checkedAt,
            manual,
          }
        } else {
          const parsed = parseAgyUsage(combined)
          if (!parsed.ok && error) {
            parsed.summary = '查询额度出错了…稍后再试试'
          }
          result = { ...parsed, checkedAt, manual }
        }

        this.agy.usage = result
        this.emit('gemini-usage-result', result)
        this._emitSourcesChanged()
      }
    )
  }

  checkConnections() {
    this._pollClaudeState()
    this._pollClaudeQuota()
    this._checkAgyExeExists()
    this._pollAgyProcess()
    if (this.agy.exeExists && !this.agy.usageBusy) {
      this.queryAgyUsage(false)
    }
    this.fishSource.checkConnections()
    return this.getSnapshot()
  }
}

module.exports = {
  CLAUDE_STATE_PATH,
  CLAUDE_QUOTA_PATH,
  AGY_EXE,
  SourcesManager,
}
