;(function () {
  'use strict'

  const api = window.panelApi
  const IDS = ['claudia', 'gemini', 'fish']
  const WANDER_LABELS = ['关闭', '偶尔', '适中', '常常']
  const TAB_KEY = 'pet3-panel-tab'
  const $ = id => document.getElementById(id)

  const state = {
    settings: null,
    sources: {},
    characters: {},
    statuses: {},
    scenes: [],
    sceneHistory: [],
    extensions: {},
    reminders: { phase: 'idle' },
    tab: 'overview',
    charId: 'claudia',
    actionCharId: 'claudia',
    actionQuery: '',
  }

  // ---- 小工具 ----
  function h(tag, props, ...children) {
    const node = document.createElement(tag)
    for (const [key, value] of Object.entries(props || {})) {
      if (key.startsWith('on')) node.addEventListener(key.slice(2), value)
      else if (key === 'accent') node.style.setProperty('--accent', `var(--${value})`)
      else if (key in node) node[key] = value
      else node.setAttribute(key, value)
    }
    node.append(...children.filter(c => c !== null && c !== undefined))
    return node
  }

  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(ns, 'svg')
    const use = document.createElementNS(ns, 'use')
    use.setAttribute('href', `#i-${name}`)
    svg.append(use)
    return svg
  }

  const setIcon = (button, name) => button.querySelector('use').setAttribute('href', `#i-${name}`)
  const portrait = id => `../../assets/app/portrait-${id}.webp`
  const nameOf = id => state.settings.characters[id].name

  function face(id) {
    const node = h('span', { className: 'face', accent: id })
    node.style.backgroundImage = `url("${portrait(id)}")`
    return node
  }

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text
  }

  // 内容没变就不重建，避免无谓的重排
  function replaceIfChanged(container, key, build) {
    if (container.dataset.key === key) return
    container.dataset.key = key
    container.replaceChildren(...build())
  }

  const clockTime = ms => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })

  function formatReset(resetSec) {
    if (!Number.isFinite(resetSec)) return ''
    const minutes = Math.round((resetSec - Date.now() / 1000) / 60)
    if (minutes <= 0) return '即将重置'
    if (minutes < 60) return `${minutes} 分钟后重置`
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return `${hours} 小时 ${minutes % 60} 分后重置`
    return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时后重置`
  }

  const feedbackTimers = new Map()
  function showFeedback(node, text, isError = false) {
    clearTimeout(feedbackTimers.get(node))
    node.textContent = text
    node.classList.toggle('error', isError)
    node.hidden = false
    feedbackTimers.set(node, setTimeout(() => { node.hidden = true }, 4500))
  }

  // ---- 设置项与控件的绑定（data-bind="分组.键" / data-char="键"） ----
  const FORMATS = {
    percent: v => `${v}%`,
    minutes: v => `${v} 分钟`,
    seconds: v => `${v} 秒`,
    seconds1: v => `${v.toFixed(1)} 秒`,
    times: v => `${v.toFixed(1)}×`,
    pace: v => `${(v / 100).toFixed(1)}×`,
    wander: v => WANDER_LABELS[v],
  }

  const readPath = path => path.split('.').reduce((obj, key) => obj?.[key], state.settings)

  function writePath(path, value) {
    const [group, key] = path.split('.')
    return api.updateSettings({ [group]: { [key]: value } })
  }

  function paintRange(input) {
    const value = Number(input.value)
    input.style.setProperty('--fill', `${((value - input.min) / (input.max - input.min)) * 100}%`)
    setText(input.nextElementSibling, FORMATS[input.dataset.format](value))
  }

  function readControl(input) {
    if (input.type === 'checkbox') return input.checked
    return input.type === 'range' || 'number' in input.dataset ? Number(input.value) : input.value
  }

  function fillControl(input, value) {
    if (input.type === 'checkbox') {
      input.checked = Boolean(value)
    } else if (input.type === 'range') {
      if (input.matches(':active')) return // 正在拖，别把滑块拽回去
      input.value = value
      paintRange(input)
    } else {
      if (input.tagName === 'SELECT' && ![...input.options].some(o => o.value === String(value))) {
        input.append(new Option(`${value} 分钟`, value))
      }
      input.value = value
    }
  }

  function bindControls() {
    const listen = (input, write) => {
      input.addEventListener(input.type === 'range' ? 'input' : 'change', () => {
        if (input.type === 'range') paintRange(input)
        write(readControl(input))
      })
    }
    for (const input of document.querySelectorAll('[data-bind]')) {
      listen(input, value => writePath(input.dataset.bind, value))
    }
    for (const input of document.querySelectorAll('[data-char]')) {
      listen(input, value => api.updateCharacter(state.charId, { [input.dataset.char]: value }))
    }
  }

  function renderBoundControls() {
    for (const input of document.querySelectorAll('.tab-page.active [data-bind]')) {
      fillControl(input, readPath(input.dataset.bind))
    }
    for (const block of document.querySelectorAll('.tab-page.active [data-show-if]')) {
      block.hidden = !readPath(block.dataset.showIf)
    }
    for (const button of document.querySelectorAll('.tab-page.active [data-shortcut]')) {
      if (!button.classList.contains('recording')) setText(button, readPath(button.dataset.shortcut).replaceAll('+', ' + '))
    }
  }

  // ---- 快捷键：点一下，再直接按组合键 ----
  function keyNameOf(event) {
    const { code, key } = event
    if (/^Key[A-Z]$/.test(code)) return code.slice(3)
    if (/^Digit\d$/.test(code)) return code.slice(5)
    if (/^F\d{1,2}$/.test(key)) return key
    return { Space: 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Home: 'Home', End: 'End' }[code] || null
  }

  function bindShortcutButton(button) {
    const finish = () => {
      button.classList.remove('recording')
      update()
    }
    button.addEventListener('click', () => {
      button.classList.add('recording')
      button.textContent = '请按组合键…'
      button.focus()
    })
    button.addEventListener('blur', finish)
    button.addEventListener('keydown', event => {
      if (!button.classList.contains('recording')) return
      event.preventDefault()
      if (event.key === 'Escape') return finish()
      const keyName = keyNameOf(event)
      if (!keyName) return
      const mods = [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift'].filter(Boolean)
      // 单个字母或只带 Shift 会抢走平时打字的按键，只有 F1~F12 这类键可以单独用
      if (!event.ctrlKey && !event.altKey && !/^F\d/.test(keyName)) {
        button.textContent = '要带上 Ctrl 或 Alt'
        return
      }
      writePath(button.dataset.shortcut, [...mods, keyName].join('+')).then(finish)
    })
  }

  // ---- 外框 ----
  function renderChrome() {
    const { general } = state.settings
    let note = ''
    if (state.extensions.autoDnd?.active) note = '全屏中，她们先躲起来了'
    else if (general.dnd) note = '勿扰中'
    else if (state.reminders.phase === 'focus') note = `专注到 ${clockTime(state.reminders.endsAt)}`
    else if (state.reminders.phase === 'break') note = `休息到 ${clockTime(state.reminders.endsAt)}`
    $('sidebar-state').hidden = !note
    setText($('sidebar-state'), note)
  }

  function switchTab(tab) {
    if (!document.getElementById(`tab-${tab}`)) tab = 'overview'
    state.tab = tab
    localStorage.setItem(TAB_KEY, tab)
    for (const button of document.querySelectorAll('.nav-item')) {
      if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page')
      else button.removeAttribute('aria-current')
    }
    for (const page of document.querySelectorAll('.tab-page')) page.classList.toggle('active', page.id === `tab-${tab}`)
    document.querySelector('.main-content').scrollTop = 0
    if (tab === 'general') refreshMetrics()
    update()
  }

  // ---- 总览 ----
  const petCards = {}

  function buildPetCard(id) {
    const card = {
      status: h('div', { className: 'pet-status' }),
      name: h('div', { className: 'pet-name' }),
      chat: h('button', { className: 'icon-btn', onclick: () => api.openChat(id) }, icon('chat')),
      sound: h('button', {
        className: 'icon-btn',
        onclick: () => api.updateCharacter(id, { soundEnabled: !state.settings.characters[id].soundEnabled }),
      }, icon('sound')),
      toggle: h('input', {
        type: 'checkbox',
        className: 'toggle',
        onchange: event => api.updateCharacter(id, { visible: event.target.checked }),
      }),
      quota: h('div', { className: 'quota-lines' }),
      refresh: h('button', { className: 'icon-btn', onclick: () => api.queryQuota(id) }, icon('refresh')),
    }
    card.stage = h('button', {
      className: 'pet-stage',
      onclick: () => {
        state.charId = id
        switchTab('characters')
      },
    }, h('img', { src: portrait(id), alt: '' }))
    card.root = h('article', { className: 'pet-card', accent: id },
      h('div', { className: 'pet-top' }, card.stage, h('div', { className: 'pet-tools' }, card.refresh, card.chat, card.sound)),
      h('div', { className: 'pet-body' },
        h('div', { className: 'pet-head' }, h('div', { className: 'row-text' }, card.name, card.status), card.toggle),
        card.quota))
    return card
  }

  function quotaBar(label, percent, note) {
    const known = Number.isFinite(percent)
    const bar = h('div', { className: 'track-fill' })
    bar.style.width = `${known ? percent : 0}%`
    return h('div', { className: `quota${known && percent <= 15 ? ' low' : ''}`, title: note || '' },
      h('div', { className: 'quota-label' }, h('span', {}, note ? `${label} · ${note}` : label), h('strong', {}, known ? `${percent}%` : '未知')),
      h('div', { className: 'track' }, bar))
  }

  // 每位角色额度区要显示的内容：{ bars } / { balance } / { text }
  function quotaView(id) {
    const source = state.sources[id] || {}
    if (id === 'claudia') {
      const bars = (source.quota?.bars || []).slice(0, 2)
      if (!bars.length) return { text: '还没读到 Claude 的额度' }
      return { bars: bars.map(b => [b.label, Number.isFinite(b.left) ? Math.round(b.left * 100) : null, formatReset(b.reset)]) }
    }
    if (id === 'gemini') {
      const usage = source.usage
      if (usage?.ok && (usage.fiveHourLeft !== null || usage.weeklyLeft !== null)) {
        return { bars: [['5小时', usage.fiveHourLeft, ''], ['本周', usage.weeklyLeft, '']] }
      }
      if (source.usageBusy) return { text: '正在查额度…' }
      if (usage && !usage.ok) return { text: usage.summary || '额度没查到' }
      return { text: source.exeExists ? '点右边的按钮查额度' : '没有找到 agy 命令行' }
    }
    const balance = source.balance || {}
    if (balance.ok && balance.formatted) return { balance: balance.formatted, low: balance.low, note: balance.note || balance.tierLabel || '' }
    if (balance.busy) return { text: '正在查余额…' }
    return { text: balance.error || (balance.hasApiKey ? '点右边的按钮查余额' : '在「连接」里填好 Key 就能看余额') }
  }

  function statusOf(id) {
    if (state.settings.general.dnd) return '勿扰中'
    if (state.extensions.autoDnd?.active) return '全屏中，先躲起来了'
    if (!state.settings.characters[id].visible) return '藏起来了'
    return state.statuses[id]?.label || '待机中'
  }

  function renderPetCard(id) {
    const card = petCards[id]
    const cfg = state.settings.characters[id]
    const here = cfg.visible && !state.settings.general.dnd
    const busy = id === 'gemini' ? state.sources.gemini?.usageBusy : id === 'fish' ? state.sources.fish?.balance?.busy : false

    setText(card.name, cfg.name)
    setText(card.status, statusOf(id))
    card.root.classList.toggle('away', !here || Boolean(state.extensions.autoDnd?.active))
    card.stage.title = `调整${cfg.name}`
    card.stage.setAttribute('aria-label', `调整${cfg.name}`)
    card.toggle.checked = here
    card.toggle.setAttribute('aria-label', `让${cfg.name}出现在桌面上`)

    card.chat.hidden = !state.settings.extensions.aiChat
    card.chat.disabled = !here
    card.chat.title = `和${cfg.name}聊天`
    card.sound.hidden = !state.characters[id]?.hasAudio
    card.sound.title = cfg.soundEnabled ? '声音开着，点击静音' : '静音中，点击打开声音'
    setIcon(card.sound, cfg.soundEnabled ? 'sound' : 'sound-off')
    card.refresh.title = id === 'fish' ? '查余额' : '查额度'
    card.refresh.disabled = Boolean(busy)
    card.refresh.classList.toggle('spinning', Boolean(busy))

    const view = quotaView(id)
    replaceIfChanged(card.quota, JSON.stringify(view), () => {
      if (view.bars) return view.bars.map(args => quotaBar(...args))
      if (view.balance) return [h('div', { className: `balance${view.low ? ' low' : ''}` }, view.balance), h('div', { className: 'muted' }, view.note)]
      return [h('div', { className: 'muted' }, view.text)]
    })
  }

  function renderFocus() {
    const { phase, endsAt, totalMs } = state.reminders
    const running = phase !== 'idle'
    const { focusMin, breakMin } = state.settings.reminders
    const leftMs = running ? Math.max(0, endsAt - Date.now()) : focusMin * 60000
    const seconds = Math.ceil(leftMs / 1000)
    setText($('focus-title'), { idle: '专注计时', focus: '专注中', break: '休息一下' }[phase])
    setText($('focus-time'), `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`)
    setText($('btn-focus'), running ? '结束' : '开始')
    $('btn-focus').classList.toggle('btn-primary', !running)
    $('focus-fill').style.width = running ? `${100 - (leftMs / totalMs) * 100}%` : '0'
    $('focus-choices').hidden = running
    for (const button of $('focus-choices').children) button.setAttribute('aria-pressed', String(Number(button.dataset.min) === focusMin))
    $('focus-card').title = running ? '' : `专注 ${focusMin} 分钟，然后休息 ${breakMin} 分钟`
  }

  function renderOverview() {
    const { general, characters } = state.settings
    const here = IDS.filter(id => characters[id].visible)
    let summary = `${here.map(nameOf).join('、')}正在桌面上陪你`
    if (general.dnd) summary = '勿扰中，她们都安静待着'
    else if (!here.length) summary = '她们都藏起来了'
    else if (here.length === IDS.length) summary = '三个人都在桌面上'
    setText($('overview-summary'), summary)

    setText($('btn-toggle-hide-all'), here.length ? '全部藏起来' : '叫她们出来')
    $('btn-toggle-hide-all').disabled = general.dnd
    $('btn-toggle-dnd').classList.toggle('on', general.dnd)
    setText($('btn-toggle-dnd').querySelector('span'), general.dnd ? '结束勿扰' : '勿扰')

    IDS.forEach(renderPetCard)
    renderFocus()

    const { water, rest } = state.settings.reminders
    const { waterInMin, restInMin } = state.reminders
    setText($('remind-water-note'), water && waterInMin ? `大约 ${waterInMin} 分钟后提醒` : '到点有人叫你喝一口')
    setText($('remind-rest-note'), rest && restInMin ? `大约 ${restInMin} 分钟后提醒` : '坐太久会催你站起来')
  }

  // ---- 角色 ----
  function renderPetTabs(container, currentId, onSelect) {
    if (!container.children.length) {
      for (const id of IDS) {
        container.append(h('button', { className: 'pet-tab', accent: id, onclick: () => onSelect(id) }, face(id), h('span')))
      }
    }
    IDS.forEach((id, i) => {
      container.children[i].setAttribute('aria-pressed', String(id === currentId))
      setText(container.children[i].lastChild, nameOf(id))
    })
  }

  function renderCharacters() {
    const id = state.charId
    const cfg = state.settings.characters[id]
    renderPetTabs($('char-tabs'), id, nextId => {
      state.charId = nextId
      $('char-name').blur()
      update()
    })
    $('char-card').style.setProperty('--accent', `var(--${id})`)
    if (document.activeElement !== $('char-name')) $('char-name').value = cfg.name
    for (const input of document.querySelectorAll('[data-char]')) {
      fillControl(input, input.dataset.char === 'visible' ? cfg.visible && !state.settings.general.dnd : cfg[input.dataset.char])
    }
    for (const row of document.querySelectorAll('[data-needs-audio]')) row.hidden = !state.characters[id]?.hasAudio
    setText($('char-position'), Number.isFinite(cfg.x) ? '按住她就能拖到别处，下次还在那里' : '按住她就能拖到别处')
  }

  // ---- 互动 ----
  async function runScene(scene, button, feedback) {
    button.disabled = true
    const result = await api.runScene(scene.id).catch(() => null)
    showFeedback(feedback, result?.ok ? `正在演：${result.sceneName || scene.name}` : result?.reason || '这会儿演不了', !result?.ok)
    setTimeout(() => { button.disabled = false }, 500)
  }

  function buildScenes() {
    for (const scene of state.scenes) {
      const chip = h('button', { className: 'btn', title: scene.description }, scene.name)
      chip.addEventListener('click', () => runScene(scene, chip, $('scene-feedback-overview')))
      $('overview-scenes').append(chip)

      const button = h('button', { className: 'btn' }, '演一段')
      button.addEventListener('click', () => runScene(scene, button, $('scene-feedback')))
      $('scene-list').append(h('div', { className: 'row' },
        h('div', { className: 'row-text' }, h('div', { className: 'row-title' }, scene.name), h('div', { className: 'row-desc' }, scene.description)),
        button,
        h('input', { type: 'checkbox', className: 'toggle', 'data-bind': `interactions.${scene.settingKey}`, 'aria-label': `自动上演${scene.name}` })))
    }
  }

  function renderInteractions() {
    const list = state.sceneHistory
    replaceIfChanged($('scene-history'), JSON.stringify(list), () =>
      list.length
        ? list.map(item => h('div', { className: 'history-row' },
          h('time', {}, clockTime(item.time)),
          h('span', {}, item.sceneName),
          h('span', { className: 'muted' }, item.cast.map(actor => actor.name).join('、'))))
        : [h('p', { className: 'muted' }, '还没演过，点上面的「演一段」试试')])
  }

  // ---- 动作库 ----
  function toggleIdleClip(clipId) {
    const id = state.actionCharId
    const skipped = new Set(state.settings.characters[id].disabledIdleClips)
    if (!skipped.delete(clipId)) skipped.add(clipId)
    api.updateCharacter(id, { disabledIdleClips: [...skipped] })
  }

  function buildClip(clip) {
    const item = h('div', { className: 'clip', 'data-clip': clip.id })
    item.append(h('button', {
      className: 'clip-play',
      title: clip.name,
      onclick: () => {
        api.playClip(state.actionCharId, clip.id)
        item.classList.add('playing')
        setTimeout(() => item.classList.remove('playing'), 1500)
      },
    }, icon('play'), h('span', {}, clip.name)))
    // 只有平时会自己做的动作才有「别做」开关
    if (clip.inIdle) item.append(h('button', { className: 'icon-btn', onclick: () => toggleIdleClip(clip.id) }, icon('eye')))
    return item
  }

  function renderActions() {
    const id = state.actionCharId
    renderPetTabs($('action-tabs'), id, nextId => {
      state.actionCharId = nextId
      update()
    })
    const query = state.actionQuery.trim().toLowerCase()
    const catalog = state.characters[id]?.catalog || []
    const container = $('action-catalog')
    container.style.setProperty('--accent', `var(--${id})`)

    replaceIfChanged(container, `${id}|${query}`, () => {
      const shown = new Set()
      const groups = []
      for (const group of catalog) {
        const clips = group.clips.filter(clip => !query || clip.name.toLowerCase().includes(query))
        if (!clips.length) continue
        for (const clip of clips) shown.add(clip.id)
        groups.push(h('div', { className: 'card' },
          h('div', { className: 'card-head' }, h('h2', {}, group.category), h('span', { className: 'muted' }, `${clips.length} 个`)),
          h('div', { className: 'clip-grid' }, ...clips.map(buildClip))))
      }
      setText($('action-count'), query ? `找到 ${shown.size} 个` : `共 ${shown.size} 个`)
      return groups.length ? groups : [h('p', { className: 'muted' }, '没有找到这个名字的动作')]
    })

    const skipped = new Set(state.settings.characters[id].disabledIdleClips)
    for (const item of container.querySelectorAll('.clip')) {
      const off = skipped.has(item.dataset.clip)
      if (item.classList.toggle('skipped', off) === off && item.dataset.ready === String(off)) continue
      item.dataset.ready = String(off)
      const button = item.querySelector('.icon-btn')
      if (!button) continue
      setIcon(button, off ? 'eye-off' : 'eye')
      button.title = off ? '平时不会自己做，点击恢复' : '平时会自己做，点击让她别做'
      button.setAttribute('aria-label', `${button.title}：${item.querySelector('span').textContent}`)
      button.setAttribute('aria-pressed', String(off))
    }
  }

  // ---- 聊天与工具 ----
  const CHAT_BACKENDS = {
    claudia: 'Claude 命令行',
    gemini: 'agy 命令行，用 Google AI Pro 额度',
    fish: 'DeepSeek 接口，按用量计费',
  }
  const chatRows = {}

  function buildChatRows() {
    for (const id of IDS) {
      const row = (chatRows[id] = {
        name: h('div', { className: 'row-title' }),
        desc: h('div', { className: 'row-desc' }),
        tag: h('span', { className: 'tag' }),
        clear: h('button', { className: 'btn', onclick: () => api.clearChatHistory(id) }, '清空对话'),
      })
      $('chat-backends').append(h('div', { className: 'backend', accent: id },
        face(id), h('div', { className: 'row-text' }, row.name, row.desc), row.tag, row.clear))
    }
  }

  function renderExtensions() {
    const { aiChat, ocr, fpsMonitor } = state.extensions
    for (const id of IDS) {
      const info = aiChat?.backends?.[id] || {}
      const row = chatRows[id]
      const rounds = Number(info.rounds) || 0
      setText(row.name, nameOf(id))
      setText(row.desc, info.lastError ? `上次没回上：${info.lastError}` : rounds ? `${CHAT_BACKENDS[id]} · 记得 ${rounds} 轮` : CHAT_BACKENDS[id])
      row.desc.classList.toggle('error', Boolean(info.lastError))
      setText(row.tag, info.busy ? '回复中…' : info.available ? '可以聊' : info.label || '检测中')
      row.tag.className = `tag ${info.available ? 'ok' : 'warn'}`
      row.clear.disabled = rounds === 0
    }

    $('btn-ocr-now').disabled = Boolean(ocr?.busy)
    setText($('btn-ocr-now'), ocr?.busy ? '识别中…' : '现在框选')
    renderShortcutError('ocr', state.settings.extensions.ocr && ocr?.shortcutError ? '这个快捷键被别的程序占用了，换一个试试' : '')

    $('fps-status').hidden = !state.settings.extensions.fpsMonitor
    setText($('fps-status'), fpsMonitor?.statusText || '')
    $('fps-status').className = `tag ${{ monitoring: 'ok', waiting: '' }[fpsMonitor?.state] ?? 'warn'}`
    $('fps-permission').hidden = fpsMonitor?.state !== 'needPermission'
    if (fpsMonitor?.permissionCommand) setText($('fps-command'), fpsMonitor.permissionCommand)
  }

  function renderShortcutError(name, error) {
    const node = document.querySelector(`[data-error-for="${name}"]`)
    node.dataset.hint ??= node.textContent
    setText(node, error || node.dataset.hint)
    node.classList.toggle('error', Boolean(error))
  }

  // ---- 连接 ----
  const connectionRows = {}

  function buildConnections() {
    for (const id of IDS) {
      const row = (connectionRows[id] = {
        title: h('h2'),
        desc: h('div', { className: 'row-desc' }),
        tag: h('span', { className: 'tag' }),
        button: h('button', { className: 'btn', onclick: () => api.queryQuota(id) }, id === 'fish' ? '查余额' : '查额度'),
        facts: h('dl'),
      })
      $('connection-list').append(h('div', { className: 'card', accent: id },
        h('div', { className: 'connection' }, face(id), h('div', { className: 'row-text' }, row.title, row.desc), row.tag, row.button),
        h('details', { className: 'details' }, h('summary', {}, '详细信息'), row.facts)))
    }
  }

  function connectionView(id) {
    const source = state.sources[id] || {}
    const at = ms => (ms ? new Date(ms).toLocaleString('zh-CN') : '还没有')
    if (id === 'claudia') {
      return {
        title: 'Claude Code',
        active: source.active,
        connected: source.fileExists,
        idle: '已连上，Claude Code 现在没在干活',
        missing: '还没连上：需要给 Claude Code 装上附带的联动插件，步骤见项目主页',
        facts: [['状态文件', source.statePath], ['上次更新', at(source.lastFileMtimeMs)], ['额度更新', at(source.quotaUpdatedAt)]],
      }
    }
    if (id === 'gemini') {
      return {
        title: 'Antigravity 和 agy',
        active: source.running,
        connected: source.exeExists || source.antigravity?.installed,
        idle: '已连上，Antigravity 和 agy 现在都没在干活',
        missing: '没有找到 Antigravity 或 agy，装好之后会自动连上',
        facts: [['Antigravity', !source.antigravity?.installed ? '没有找到' : source.antigravity.working ? '正在干活' : '空闲或没打开'], ['agy 位置', source.exeExists ? source.exePath : '没有找到'], ['上次查额度', at(source.usage?.checkedAt)], ['查询结果', source.usage?.summary || '还没有']],
      }
    }
    const { dsh = {}, balance = {} } = source
    return {
      title: 'DeepSeek Harness',
      active: dsh.active,
      connected: dsh.dirExists,
      idle: '已连上，DeepSeek Harness 现在没在干活',
      missing: '还没连上：需要给 DeepSeek Harness 装上 dsh-pet 插件；只看余额的话，在下面填 Key 就行',
      facts: [['事件目录', dsh.bridgeDir], ['最近事件', at(dsh.lastEventTs * 1000)], ['上次查余额', at(balance.checkedAt)]],
    }
  }

  function renderConnections() {
    for (const id of IDS) {
      const view = connectionView(id)
      const row = connectionRows[id]
      setText(row.title, `${nameOf(id)} · ${view.title}`)
      setText(row.desc, view.active ? '正在忙，她也跟着干活' : view.connected ? view.idle : view.missing)
      setText(row.tag, view.active ? '忙碌中' : view.connected ? '已连接' : '未连接')
      row.tag.className = `tag ${view.connected ? 'ok' : 'warn'}`
      row.button.disabled = Boolean(id === 'gemini' ? state.sources.gemini?.usageBusy : id === 'fish' && state.sources.fish?.balance?.busy)
      replaceIfChanged(row.facts, JSON.stringify(view.facts), () =>
        view.facts.flatMap(([label, value]) => [h('dt', {}, label), h('dd', {}, h('code', {}, value || '未知'))]))
    }

    const { hasApiKey, balanceThresholds } = state.settings.deepseek
    setText($('ds-status'), hasApiKey ? '已保存 Key' : '还没填 Key')
    $('ds-status').className = `tag ${hasApiKey ? 'ok' : ''}`
    $('btn-ds-clear').disabled = !hasApiKey
    for (const input of document.querySelectorAll('[data-threshold]')) {
      if (document.activeElement !== input) input.value = balanceThresholds[input.dataset.threshold]
    }
  }

  // ---- 设置 ----
  function renderGeneral() {
    for (const button of $('theme-choices').children) {
      button.setAttribute('aria-pressed', String(button.dataset.theme === state.settings.general.theme))
    }
    renderShortcutError('hide', state.extensions.hideShortcutError)
  }

  async function refreshMetrics() {
    const data = await api.getAppMetrics()
    setText($('metrics-summary'), `内存 ${Math.round(data.totalMemoryMB)} MB · 处理器 ${data.cpuPercent.toFixed(1)}%`)
    const max = Math.max(...data.items.map(i => i.memoryMB))
    $('metrics-list').replaceChildren(...data.items.map(item => {
      const bar = h('div', { className: 'track-fill' })
      bar.style.width = `${(item.memoryMB / max) * 100}%`
      return h('div', { className: 'metric' }, h('span', {}, item.label), h('div', { className: 'track' }, bar), h('span', {}, `${Math.round(item.memoryMB)} MB`))
    }))
  }

  // ---- 渲染调度：同一帧里的多次变化合并，只画当前这一页 ----
  const PAGES = {
    overview: renderOverview,
    characters: renderCharacters,
    interactions: renderInteractions,
    actions: renderActions,
    extensions: renderExtensions,
    connections: renderConnections,
    general: renderGeneral,
    about: () => {},
  }
  let frame = 0

  function update() {
    if (frame || !state.settings) return
    frame = requestAnimationFrame(() => {
      frame = 0
      renderChrome()
      renderBoundControls()
      PAGES[state.tab]()
    })
  }

  // ---- 事件 ----
  function bindEvents() {
    bindControls()
    document.querySelectorAll('[data-shortcut]').forEach(bindShortcutButton)
    document.querySelectorAll('.nav-item').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)))
    document.querySelectorAll('[data-link]').forEach(b => b.addEventListener('click', () => api.openLink(b.dataset.link)))

    $('btn-toggle-hide-all').addEventListener('click', () => api.toggleHideAll())
    $('btn-toggle-dnd').addEventListener('click', () => api.toggleDnd())
    $('btn-focus').addEventListener('click', () => (state.reminders.phase === 'idle' ? api.startFocus() : api.stopFocus()))
    for (const button of $('focus-choices').children) {
      button.addEventListener('click', () => writePath('reminders.focusMin', Number(button.dataset.min)))
    }

    let nameTimer = null
    $('char-name').addEventListener('input', event => {
      const id = state.charId
      const name = event.target.value.trim()
      clearTimeout(nameTimer)
      if (name) nameTimer = setTimeout(() => api.updateCharacter(id, { name }), 250)
    })
    $('btn-reset-position').addEventListener('click', () => api.resetPosition(state.charId))
    $('action-search').addEventListener('input', event => {
      state.actionQuery = event.target.value
      update()
    })

    $('btn-ocr-now').addEventListener('click', () => api.startOcr())
    $('btn-fps-copy').addEventListener('click', async event => {
      await api.copyText($('fps-command').textContent)
      const button = event.target
      button.textContent = '已复制'
      setTimeout(() => { button.textContent = '复制命令' }, 1500)
    })
    $('btn-fps-recheck').addEventListener('click', async () => {
      state.extensions = await api.recheckFps()
      update()
    })

    $('btn-check-connections').addEventListener('click', async event => {
      const button = event.currentTarget
      button.disabled = true
      state.sources = await api.checkConnections()
      button.disabled = false
      update()
    })
    $('btn-ds-save').addEventListener('click', async () => {
      const key = $('ds-key').value.trim()
      if (!key) return showFeedback($('ds-feedback'), '先把 Key 填进来', true)
      const result = await api.saveDeepSeekKey(key)
      if (!result?.ok) return showFeedback($('ds-feedback'), result?.error || '没保存成功', true)
      $('ds-key').value = ''
      showFeedback($('ds-feedback'), '已加密保存，正在查余额…')
      api.queryQuota('fish')
      loadSnapshot() // 小肥鱼能不能聊天也取决于 Key
    })
    $('btn-ds-clear').addEventListener('click', async () => {
      const result = await api.clearDeepSeekKey()
      $('ds-key').value = ''
      if (result?.ok) showFeedback($('ds-feedback'), '已清除')
      loadSnapshot()
    })
    for (const input of document.querySelectorAll('[data-threshold]')) {
      input.addEventListener('change', () => {
        if (input.value !== '' && input.valueAsNumber >= 0) {
          api.updateSettings({ deepseek: { balanceThresholds: { [input.dataset.threshold]: input.valueAsNumber } } })
        }
      })
    }

    for (const button of $('theme-choices').children) {
      button.addEventListener('click', () => writePath('general.theme', button.dataset.theme))
    }
    $('btn-check-update').addEventListener('click', async event => {
      const button = event.target
      button.disabled = true
      const result = await api.checkUpdate()
      button.disabled = false
      const node = $('update-result')
      node.hidden = false
      if (!result.ok) node.replaceChildren('没连上 GitHub，稍后再试试')
      else if (!result.newer) node.replaceChildren('已经是最新版')
      else node.replaceChildren(`有新版本 ${result.latest}，`, h('button', { className: 'link', onclick: () => api.openLink('releases') }, '去下载'))
    })
  }

  function subscribe() {
    const assign = key => value => {
      state[key] = value
      update()
    }
    api.onSettingsChanged(assign('settings'))
    api.onSourcesChanged(assign('sources'))
    api.onSceneHistoryChanged(assign('sceneHistory'))
    api.onExtensionsStatusChanged(assign('extensions'))
    api.onRemindersChanged(assign('reminders'))
    api.onPetStatusChanged(({ id, status }) => {
      state.statuses[id] = status
      update()
    })
    api.onPositionChanged(({ id, x, y }) => {
      Object.assign(state.settings.characters[id], { x, y })
      update()
    })
    api.onRefresh(loadSnapshot)
  }

  async function loadSnapshot() {
    const { version, ...rest } = await api.getSnapshot()
    Object.assign(state, rest)
    setText($('about-version'), version)
    update()
  }

  async function boot() {
    await loadSnapshot()
    for (const id of IDS) {
      petCards[id] = buildPetCard(id)
      $('pet-cards').append(petCards[id].root)
    }
    buildScenes()
    buildChatRows()
    buildConnections()
    bindEvents()
    subscribe()
    switchTab(localStorage.getItem(TAB_KEY) || 'overview')

    setInterval(() => {
      if (document.hidden) return
      if (state.tab === 'overview' && state.reminders.phase !== 'idle') renderFocus()
    }, 1000)
    setInterval(() => {
      if (!document.hidden && state.tab === 'general') refreshMetrics()
    }, 3000)
  }

  boot().catch(err => console.error('[pet3:panel] 初始化失败:', err))
})()
