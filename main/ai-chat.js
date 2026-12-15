'use strict'

const fs = require('fs')
const path = require('path')
const EventEmitter = require('events')
const { execFile } = require('child_process')
const { BrowserWindow, net, screen } = require('electron')
const { CHARACTER_IDS } = require('./settings')
const { AGY_EXE, CLAUDE_EXE, displayPath } = require('./cli-paths')
const { stripAnsi } = require('./usage-parser')

const PROJECT_ROOT = path.resolve(__dirname, '..')
const CHAT_INPUT_HTML = path.join(PROJECT_ROOT, 'renderer', 'chat-input', 'index.html')
const CHAT_INPUT_PRELOAD = path.join(PROJECT_ROOT, 'preload', 'chat-input-preload.js')

const DEEPSEEK_CHAT_URL = 'https://api.deepseek.com/chat/completions'

const MAX_ROUNDS = 8
const REQUEST_TIMEOUT_MS = 90000
const MAX_MESSAGE_LEN = 2000

const DEFAULT_PERSONAS = {
  claudia:
    '你是 Claudia，一位温柔可靠、爱看书的前辈桌宠。请用中文口语化地回复，语气柔和亲切，控制在 1 到 3 句话，不要使用任何 Markdown 格式。',
  gemini:
    '你是吉米乃，一只元气满满的猫耳娘桌宠，句尾常带 ✨。请用中文口语化地回复，活泼简短，控制在 1 到 3 句话，不要使用任何 Markdown 格式。',
  fish:
    '你是小肥鱼，一只贪吃爱摸鱼的深海小鲸鱼女仆桌宠，自称“本鱼”，口头禅是“呜噜噜”。请用中文口语化地回复，可爱简短，控制在 1 到 3 句话，不要使用任何 Markdown 格式。',
}

const THINKING_LINES = {
  claudia: '让我想想……',
  gemini: '唔……吉米乃在认真思考中 ✨',
  fish: '呜噜噜…让本鱼想一下～',
}

const ERROR_BUBBLES = {
  claudia: '抱歉，我这边好像连不上……',
  gemini: '呜哇，信号好像断掉了呢…稍后再试试吧 ✨',
  fish: '呜噜噜…深海信号不好，本鱼没连上…',
}

function computeBubbleDurationMs(text, baseSec = 3.0) {
  const base = Math.max(1.5, Number(baseSec) || 3.0)
  const len = String(text || '').length
  const extra = Math.ceil(len / 10)
  const totalSec = Math.min(20, Math.max(base, base + extra))
  return Math.round(totalSec * 1000)
}

class AiChatManager extends EventEmitter {
  constructor(settingsStore, stageManager, sourcesManager, callbacks = {}) {
    super()
    this.settingsStore = settingsStore
    this.stageManager = stageManager
    this.sourcesManager = sourcesManager
    this.callbacks = callbacks

    this.enabled = false
    this.inputWindow = null
    this.activeInputCharId = null

    // charId -> Array<{ role: 'user'|'assistant', content: string }>
    this.histories = new Map()
    this.busyMap = new Map()
    this.lastErrors = new Map()
    this.activeRequests = new Map()

    for (const id of CHARACTER_IDS) {
      this.histories.set(id, [])
      this.busyMap.set(id, false)
      this.lastErrors.set(id, '')
    }
  }

  startIfEnabled() {
    this.setEnabled(Boolean(this.settingsStore.get()?.extensions?.aiChat))
  }

  onSettingsChanged(nextSettings, prevSettings) {
    const prev = Boolean(prevSettings?.extensions?.aiChat)
    const next = Boolean(nextSettings?.extensions?.aiChat)
    if (prev !== next) {
      this.setEnabled(next)
    } else if (
      prevSettings?.deepseek?.hasApiKey !== nextSettings?.deepseek?.hasApiKey ||
      prevSettings?.extensions?.aiChatClaudiaModel !== nextSettings?.extensions?.aiChatClaudiaModel
    ) {
      this.emit('status-changed', this.getStatus())
    }
  }

  setEnabled(flag) {
    const next = Boolean(flag)
    if (next === this.enabled) return
    this.enabled = next
    if (!this.enabled) {
      this.closeInputWindow()
      this._cancelAllRequests()
    }
    this.emit('status-changed', this.getStatus())
  }

  stop() {
    this.closeInputWindow()
    this._cancelAllRequests()
    this.enabled = false
  }

  isBusy(charId) {
    return Boolean(this.busyMap.get(charId))
  }

  isInputWebContents(webContents) {
    return Boolean(this.inputWindow && !this.inputWindow.isDestroyed() && this.inputWindow.webContents === webContents)
  }

  getActiveInputCharId() {
    return this.activeInputCharId
  }

  _cancelAllRequests() {
    for (const [id, req] of this.activeRequests.entries()) {
      try {
        req.cancel?.()
      } catch {
        // 忽略取消异常
      }
      this.activeRequests.delete(id)
      this.busyMap.set(id, false)
    }
  }

  _checkBackend(id) {
    if (id === 'claudia') {
      let ok = false
      try {
        ok = fs.existsSync(CLAUDE_EXE)
      } catch {
        ok = false
      }
      return {
        available: ok,
        state: ok ? 'ready' : 'missing',
        label: ok ? '已找到' : '未安装',
        detail: displayPath(CLAUDE_EXE),
      }
    }
    if (id === 'gemini') {
      let ok = false
      try {
        ok = fs.existsSync(AGY_EXE)
      } catch {
        ok = false
      }
      return {
        available: ok,
        state: ok ? 'ready' : 'missing',
        label: ok ? '已找到' : '未安装',
        detail: displayPath(AGY_EXE),
      }
    }
    const hasKey = Boolean(this.sourcesManager?.fishSource?._hasEncryptedKey())
    return {
      available: hasKey,
      state: hasKey ? 'ready' : 'noKey',
      label: hasKey ? '已就绪' : '未填 Key',
      detail: 'DeepSeek API',
    }
  }

  getStatus() {
    const settings = this.settingsStore.get()
    const backends = {}
    for (const id of CHARACTER_IDS) {
      const check = this._checkBackend(id)
      const hist = this.histories.get(id) || []
      backends[id] = {
        ...check,
        busy: Boolean(this.busyMap.get(id)),
        rounds: Math.floor(hist.length / 2),
        lastError: this.lastErrors.get(id) || '',
      }
    }
    return {
      enabled: this.enabled,
      claudiaModel: settings?.extensions?.aiChatClaudiaModel || 'default',
      backends,
    }
  }

  clearHistory(charId = null) {
    if (charId && CHARACTER_IDS.includes(charId)) {
      this.histories.set(charId, [])
      this.lastErrors.set(charId, '')
      if (this.stageManager.isPetVisible(charId)) {
        const lines = {
          claudia: '好，之前的对话都收起来啦～',
          gemini: '记忆清空完毕！重新开始聊吧 ✨',
          fish: '呜噜噜～本鱼把刚才的聊天记录吃掉啦！',
        }
        this.stageManager.sendToPet(charId, 'scene:say', {
          line: lines[charId] || '对话已清空～',
          bubbleMs: 3200,
        })
      }
    } else {
      for (const id of CHARACTER_IDS) {
        this.histories.set(id, [])
        this.lastErrors.set(id, '')
      }
    }
    this.emit('status-changed', this.getStatus())
    return { ok: true }
  }

  closeInputWindow() {
    this.activeInputCharId = null
    if (this.inputWindow && !this.inputWindow.isDestroyed()) {
      try {
        this.inputWindow.destroy()
      } catch {
        // 忽略
      }
    }
    this.inputWindow = null
  }

  _computeInputWindowBounds(charId, winW = 304, winH = 82) {
    const petWin = this.stageManager.getPetWindow(charId)
    let anchorRect = null
    let display = screen.getPrimaryDisplay()

    if (petWin && !petWin.isDestroyed()) {
      anchorRect = petWin.getBounds()
      display = screen.getDisplayMatching(anchorRect) || display
    }

    const wa = display.workArea
    let x = Math.round(wa.x + (wa.width - winW) / 2)
    let y = Math.round(wa.y + wa.height - winH - 48)

    if (anchorRect) {
      // 优先放在角色窗左侧或右侧，空间不足则放在正上方
      const gap = 8
      if (anchorRect.x - gap - winW >= wa.x) {
        x = anchorRect.x - gap - winW
        y = Math.round(anchorRect.y + anchorRect.height * 0.45 - winH / 2)
      } else if (anchorRect.x + anchorRect.width + gap + winW <= wa.x + wa.width) {
        x = anchorRect.x + anchorRect.width + gap
        y = Math.round(anchorRect.y + anchorRect.height * 0.45 - winH / 2)
      } else {
        x = Math.round(anchorRect.x + (anchorRect.width - winW) / 2)
        y = anchorRect.y - winH - gap
      }
    }

    x = Math.max(wa.x + 8, Math.min(wa.x + wa.width - winW - 8, x))
    y = Math.max(wa.y + 8, Math.min(wa.y + wa.height - winH - 8, y))
    return { x, y, width: winW, height: winH }
  }

  openInputWindow(charId) {
    if (!this.enabled || !CHARACTER_IDS.includes(charId)) return false
    this.callbacks.onCharUsed?.(charId)

    this.closeInputWindow()

    const settings = this.settingsStore.get()
    const charCfg = settings.characters?.[charId]
    const charData = this.stageManager.getCharacterData(charId)
    const name = charCfg?.name || charData?.config?.name || charId
    const accent = charData?.config?.accent || '#7c5ce6'
    const bounds = this._computeInputWindowBounds(charId)

    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      hasShadow: true,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: CHAT_INPUT_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', e => e.preventDefault())

    let canCloseOnBlur = false
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return
      win.show()
      win.focus()
      setTimeout(() => {
        canCloseOnBlur = true
      }, 150)
    })

    win.on('blur', () => {
      if (!canCloseOnBlur) return
      if (this.inputWindow === win) {
        this.closeInputWindow()
      } else if (!win.isDestroyed()) {
        win.destroy()
      }
    })

    win.on('closed', () => {
      if (this.inputWindow === win) {
        this.inputWindow = null
        this.activeInputCharId = null
      }
    })

    this.inputWindow = win
    this.activeInputCharId = charId

    win.loadFile(CHAT_INPUT_HTML, {
      query: {
        name,
        accent,
        busy: this.isBusy(charId) ? '1' : '0',
      },
    })

    return true
  }

  _getPersona(charId) {
    const data = this.stageManager.getCharacterData(charId)
    const persona = data?.config?.chatPersona
    if (typeof persona === 'string' && persona.trim()) return persona.trim()
    return DEFAULT_PERSONAS[charId] || DEFAULT_PERSONAS.claudia
  }

  _formatHistoryForText(charId, charName) {
    const hist = this.histories.get(charId) || []
    if (!hist.length) return ''
    return hist
      .map(m => `${m.role === 'user' ? '用户' : charName}：${m.content}`)
      .join('\n')
  }

  async sendMessage(charId, rawText) {
    if (!this.enabled) {
      return { ok: false, error: 'AI 聊天功能未开启' }
    }
    if (!CHARACTER_IDS.includes(charId)) {
      return { ok: false, error: '无效的角色 ID' }
    }
    if (typeof rawText !== 'string') {
      return { ok: false, error: '消息内容无效' }
    }
    const text = rawText.trim().slice(0, MAX_MESSAGE_LEN)
    if (!text) {
      return { ok: false, error: '消息不能为空' }
    }
    if (this.busyMap.get(charId)) {
      return { ok: false, error: '正在思考上一条消息，请稍候' }
    }

    this.callbacks.onCharUsed?.(charId)
    this.callbacks.onChatStart?.(charId)

    const settings = this.settingsStore.get()
    const charName = settings.characters?.[charId]?.name || charId
    const persona = this._getPersona(charId)

    this.busyMap.set(charId, true)
    this.lastErrors.set(charId, '')
    this.emit('status-changed', this.getStatus())

    // 如果角色当前可见，切换 thinking 姿势等待回复
    this.stageManager.sendToPet(charId, 'pet:chat-state', {
      state: 'thinking',
      text: THINKING_LINES[charId] || '思考中……',
      durationMs: REQUEST_TIMEOUT_MS + 3000,
    })

    try {
      let reply = ''
      if (charId === 'claudia') {
        const model = settings.extensions?.aiChatClaudiaModel || 'default'
        reply = await this._askClaudia(text, persona, charName, model)
      } else if (charId === 'gemini') {
        reply = await this._askGemini(text, persona, charName)
      } else {
        reply = await this._askFish(text, persona)
      }

      const cleaned = stripAnsi(String(reply || '')).trim()
      if (!cleaned) {
        throw Object.assign(new Error('模型返回了空内容'), { userReason: '模型返回了空内容' })
      }

      // 保留最近 8 轮对话历史（不落盘）
      const hist = this.histories.get(charId) || []
      hist.push({ role: 'user', content: text })
      hist.push({ role: 'assistant', content: cleaned })
      if (hist.length > MAX_ROUNDS * 2) {
        hist.splice(0, hist.length - MAX_ROUNDS * 2)
      }
      this.histories.set(charId, hist)
      this.lastErrors.set(charId, '')

      const baseSec = Number(this.settingsStore.get()?.interactions?.bubbleDurationSec) || 3.0
      const durationMs = computeBubbleDurationMs(cleaned, baseSec)

      this.stageManager.sendToPet(charId, 'pet:chat-state', {
        state: 'reply',
        text: cleaned,
        durationMs,
      })

      return { ok: true, reply: cleaned }
    } catch (err) {
      if (err && err.cancelled) {
        this.stageManager.sendToPet(charId, 'pet:chat-state', { state: 'cancel' })
        return { ok: false, error: '已取消' }
      }
      const reason = err?.userReason || err?.message || '请求失败'
      this.lastErrors.set(charId, String(reason).slice(0, 160))

      const bubbleText = err?.customBubble || ERROR_BUBBLES[charId] || '抱歉，刚才好像没连上……'
      const baseSec = Number(this.settingsStore.get()?.interactions?.bubbleDurationSec) || 3.0
      const durationMs = computeBubbleDurationMs(bubbleText, baseSec)

      this.stageManager.sendToPet(charId, 'pet:chat-state', {
        state: 'error',
        text: bubbleText,
        durationMs,
      })

      return { ok: false, error: reason }
    } finally {
      this.activeRequests.delete(charId)
      this.busyMap.set(charId, false)
      this.emit('status-changed', this.getStatus())
    }
  }

  _askClaudia(userText, persona, charName, model) {
    if (!fs.existsSync(CLAUDE_EXE)) {
      return Promise.reject(
        Object.assign(new Error('未找到 Claude Code CLI'), {
          userReason: `未安装 Claude Code CLI（${displayPath(CLAUDE_EXE)}）`,
          customBubble: '抱歉，我这边找不到 claude.exe……',
        })
      )
    }

    const histText = this._formatHistoryForText('claudia', charName)
    const stdinPayload = histText
      ? `以下是你们刚才的对话记录（供保持上下文，请自然接话，不要重复复述）：\n${histText}\n\n用户现在说：\n${userText}`
      : userText

    const args = [
      '-p',
      '--tools',
      '',
      '--no-session-persistence',
      '--output-format',
      'text',
      // 用 append 而不是替换系统提示：部分中转服务会拒绝被替换系统提示的请求
      '--append-system-prompt',
      `接下来你不是编程助手，而是在用户桌面上陪伴的桌宠角色。请完全以这个角色说话：\n${persona}`,
      '--settings',
      '{"disableAllHooks":true}',
    ]
    // 'default' = 跟随 Claude 命令行自己的模型设置（中转服务可能只开放特定模型）
    if (model === 'haiku' || model === 'sonnet') args.push('--model', model)

    return new Promise((resolve, reject) => {
      let cancelled = false
      const child = execFile(
        CLAUDE_EXE,
        args,
        {
          timeout: REQUEST_TIMEOUT_MS,
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024,
          encoding: 'utf8',
          // 如果 pet3 是从某个 Claude Code 会话里启动的，会继承它的 CLAUDECODE / CLAUDE_CODE_* 变量
          // （例如 CLAUDE_CODE_SIMPLE=1 会让 claude 不读登录信息），这里去掉，按普通终端的方式运行
          env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDECODE$|^CLAUDE_CODE_/i.test(k))),
        },
        (error, stdout, stderr) => {
          if (cancelled) {
            return reject(Object.assign(new Error('cancelled'), { cancelled: true }))
          }
          if (error) {
            // claude -p 的报错有时写在 stdout（例如 Not logged in），两个都看
            const detail = `${String(stderr || '').trim()}\n${String(stdout || '').trim()}`.trim()
            let msg = error.killed
              ? 'Claudia 回复超时（90秒）'
              : (detail.split(/\r?\n/)[0] || 'Claude CLI 调用失败')
            const extra = {}
            if (/not logged in|\/login/i.test(detail)) {
              msg = 'Claude 命令行还没登录：在终端运行 claude，输入 /login 登录一次即可'
              extra.customBubble = '我这边还没登录 Claude 命令行呢……请在终端运行 claude 并 /login 一次～'
            }
            return reject(Object.assign(new Error(msg), { userReason: msg.slice(0, 140), ...extra }))
          }
          resolve(stdout)
        }
      )

      this.activeRequests.set('claudia', {
        cancel: () => {
          cancelled = true
          try {
            child.kill()
          } catch {
            // 忽略
          }
        },
      })

      try {
        child.stdin.on('error', () => {})
        child.stdin.end(stdinPayload, 'utf8')
      } catch {
        // 忽略 stdin 提前关闭
      }
    })
  }

  _askGemini(userText, persona, charName) {
    if (!fs.existsSync(AGY_EXE)) {
      return Promise.reject(
        Object.assign(new Error('未找到 agy.exe'), {
          userReason: `未安装 agy CLI（${displayPath(AGY_EXE)}）`,
          customBubble: '呜哇，找不到 agy.exe 呢…请检查安装路径 ✨',
        })
      )
    }

    const histText = this._formatHistoryForText('gemini', charName)
    const parts = [
      persona,
      '要求：只用文字回答，不要调用任何工具、不要读写文件。',
    ]
    if (histText) {
      parts.push(`最近对话记录：\n${histText}`)
    }
    parts.push(`用户现在说：\n${userText}`)
    const combinedPrompt = parts.join('\n\n')

    const args = ['-p', combinedPrompt, '--print-timeout', '90s', '--disable-slash-commands']

    return new Promise((resolve, reject) => {
      let cancelled = false
      let settled = false
      let childPid = null

      const finishPid = () => {
        if (childPid) {
          this.sourcesManager.unmarkOwnAgyPid(childPid)
          childPid = null
        }
      }

      const child = execFile(
        AGY_EXE,
        args,
        {
          timeout: REQUEST_TIMEOUT_MS,
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024,
          encoding: 'utf8',
          // 同 sources.js：不让 agy 另起更新检查进程，避免闪出终端窗口
          env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        },
        (error, stdout, stderr) => {
          finishPid()
          if (settled) return
          settled = true
          if (cancelled) {
            return reject(Object.assign(new Error('cancelled'), { cancelled: true }))
          }
          if (error) {
            const msg = error.killed
              ? '吉米乃回复超时（90秒）'
              : (String(stderr || '').trim().split(/\r?\n/)[0] || error.message || 'agy CLI 调用失败')
            return reject(Object.assign(new Error(msg), { userReason: msg.slice(0, 140) }))
          }
          resolve(stdout)
        }
      )

      // 立即登记自身发起的 agy 进程 PID，避免触发「派活小剧场」
      if (child && child.pid) {
        childPid = child.pid
        this.sourcesManager.markOwnAgyPid(childPid)
      }

      child.once('exit', () => finishPid())

      this.activeRequests.set('gemini', {
        cancel: () => {
          cancelled = true
          try {
            child.kill()
          } catch {
            // 忽略
          }
          finishPid()
        },
      })
    })
  }

  async _askFish(userText, persona) {
    const apiKey = this.sourcesManager?.fishSource?._getDecryptedApiKey()
    if (!apiKey) {
      throw Object.assign(new Error('未设置 DeepSeek API Key'), {
        userReason: '未填 DeepSeek Key（请去「连接」页设置）',
        customBubble: '呜噜噜～去面板「连接」页填 DeepSeek Key 才能陪你聊天哦！',
      })
    }

    const hist = this.histories.get('fish') || []
    const messages = [
      { role: 'system', content: persona },
      ...hist,
      { role: 'user', content: userText },
    ]

    const controller = new AbortController()
    let cancelled = false
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

    this.activeRequests.set('fish', {
      cancel: () => {
        cancelled = true
        controller.abort()
      },
    })

    try {
      const resp = await net.fetch(DEEPSEEK_CHAT_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages,
        }),
        signal: controller.signal,
      })

      if (!resp.ok) {
        let msg = `DeepSeek 请求失败（HTTP ${resp.status}）`
        if (resp.status === 401 || resp.status === 403) {
          msg = 'DeepSeek API Key 无效或已失效，请在「连接」页检查'
        } else if (resp.status === 402) {
          msg = 'DeepSeek 余额不足，无法发起聊天'
        } else if (resp.status === 429) {
          msg = 'DeepSeek 请求过于频繁，请稍后再试'
        }
        throw Object.assign(new Error(msg), { userReason: msg })
      }

      const data = await resp.json()
      const content = data?.choices?.[0]?.message?.content
      if (typeof content !== 'string' || !content.trim()) {
        throw Object.assign(new Error('DeepSeek 未返回有效内容'), { userReason: 'DeepSeek 返回内容为空' })
      }
      return content
    } catch (err) {
      if (cancelled) {
        throw Object.assign(new Error('cancelled'), { cancelled: true })
      }
      if (err && err.userReason) throw err
      const isTimeout = err && (err.name === 'AbortError' || /abort/i.test(String(err.message)))
      const msg = isTimeout ? '小肥鱼回复超时（90秒）' : '无法连接 DeepSeek 接口，请检查网络'
      // 绝不记录 API Key
      console.warn('[pet3:ai-chat] DeepSeek 聊天请求失败:', isTimeout ? 'timeout' : 'network_error')
      throw Object.assign(new Error(msg), { userReason: msg })
    } finally {
      clearTimeout(timer)
    }
  }
}

module.exports = {
  CLAUDE_EXE,
  MAX_MESSAGE_LEN,
  AiChatManager,
}
