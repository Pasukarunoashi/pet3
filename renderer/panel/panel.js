const WANDER_LABELS = ['关闭', '偶尔', '适中', '常常']
;(function () {
  'use strict'

  const CHAR_IDS = ['claudia', 'gemini', 'fish']
  const CHAR_ACCENTS = {
    claudia: '#e8a33d',
    gemini: '#9B72CB',
    fish: '#3b82f6',
  }

  const $ = id => document.getElementById(id)

  let state = {
    version: '0.1.0',
    settings: null,
    sources: null,
    characters: {},
    statuses: {},
    scenes: [],
    sceneHistory: [],
    extensionsStatus: null,
    activeTab: 'overview',
    selectedCharTab: 'claudia',
    selectedActionsChar: 'claudia',
    actionsSearch: '',
  }

  let metricsTimer = null
  let nameInputTimer = null
  let sceneFeedbackTimer = null
  let dsFeedbackTimer = null

  function formatTime(ms) {
    if (!ms || !Number.isFinite(ms)) return '从未更新'
    const d = new Date(ms)
    const p = n => String(n).padStart(2, '0')
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  }

  function formatReset(resetSec) {
    if (!Number.isFinite(resetSec)) return ''
    const diffMin = Math.round((resetSec - Date.now() / 1000) / 60)
    if (diffMin <= 0) return '即将重置'
    if (diffMin < 60) return `${diffMin}分后重置`
    const h = Math.floor(diffMin / 60)
    const m = diffMin % 60
    return m ? `${h}时${m}分后重置` : `${h}小时后重置`
  }

  function el(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
  }

  function showSceneFeedback(text, isErr = false) {
    const badge = $('scene-run-feedback')
    if (!badge) return
    clearTimeout(sceneFeedbackTimer)
    badge.textContent = text
    badge.classList.toggle('err', Boolean(isErr))
    badge.hidden = false
    sceneFeedbackTimer = setTimeout(() => {
      badge.hidden = true
    }, 3600)
  }

  function showDsFeedback(text, isErr = false) {
    const box = $('ds-key-feedback')
    if (!box) return
    clearTimeout(dsFeedbackTimer)
    box.textContent = text
    box.classList.toggle('err', Boolean(isErr))
    box.hidden = false
    dsFeedbackTimer = setTimeout(() => {
      box.hidden = true
    }, 5000)
  }

  // ---- 导航切换 ----
  function switchTab(tabName) {
    state.activeTab = tabName
    document.querySelectorAll('#sidebar-nav .nav-item').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tabName)
    })
    document.querySelectorAll('.tab-page').forEach(sec => {
      sec.classList.toggle('active', sec.id === `tab-${tabName}`)
    })
    if (tabName === 'general') {
      refreshMetrics()
    }
  }

  // ---- 渲染总览 ----
  function buildQuotaBar(label, pct, rightNote, accent) {
    const row = el('div', 'quota-row')
    const top = el('div', 'quota-label-row')
    top.appendChild(el('span', '', label))
    const valStr = pct !== null ? `${pct}%${rightNote ? ' · ' + rightNote : ''}` : '未知'
    top.appendChild(el('strong', '', valStr))

    const track = el('div', 'quota-track')
    const fill = el('div', `quota-fill${pct !== null && pct <= 15 ? ' low' : ''}`)
    fill.style.width = `${pct !== null ? Math.max(0, Math.min(100, pct)) : 0}%`
    if (accent && !(pct !== null && pct <= 15)) fill.style.background = accent
    track.appendChild(fill)

    row.appendChild(top)
    row.appendChild(track)
    return row
  }

  function renderOverview() {
    if (!state.settings) return
    const { general, interactions, characters } = state.settings
    const dnd = Boolean(general.dnd)
    const autoDnd = Boolean(state.extensionsStatus?.autoDnd?.active)

    // 侧边栏勿扰标签与顶部三按钮状态
    const dndBadge = $('sidebar-dnd-badge')
    if (dndBadge) {
      if (dnd) {
        dndBadge.textContent = '勿扰模式已开启'
        dndBadge.hidden = false
      } else if (autoDnd) {
        dndBadge.textContent = '全屏中，已自动隐藏'
        dndBadge.hidden = false
      } else {
        dndBadge.hidden = true
      }
    }

    const anyVisible = CHAR_IDS.some(id => characters[id].visible)
    const anySound = CHAR_IDS.some(id => characters[id].soundEnabled)
    $('btn-toggle-hide-all').textContent = anyVisible ? '全部隐藏' : '全部显示'
    $('btn-toggle-mute-all').textContent = anySound ? '全部静音' : '开启全部声音'
    const dndBtn = $('btn-toggle-dnd')
    dndBtn.classList.toggle('active', dnd)
    dndBtn.textContent = dnd ? '退出勿扰' : '勿扰模式'

    // 三张角色卡
    const grid = $('overview-char-cards')
    grid.replaceChildren()

    for (const id of CHAR_IDS) {
      const cfg = characters[id]
      const accent = state.characters[id]?.accent || CHAR_ACCENTS[id]
      const status = state.statuses[id]
      const card = el('div', 'char-card')
      card.style.setProperty('--char-accent', accent)

      // 顶部：头像 + 名称 + 显示开关
      const top = el('div', 'char-card-top')
      const ident = el('div', 'char-identity')
      const avatar = el('div', 'char-avatar', (cfg.name || id).slice(0, 1))
      const nameEl = el('div', 'char-name', cfg.name)
      ident.appendChild(avatar)
      ident.appendChild(nameEl)

      const visToggle = document.createElement('input')
      visToggle.type = 'checkbox'
      visToggle.className = 'toggle'
      visToggle.checked = Boolean(cfg.visible) && !dnd
      visToggle.title = '显示/隐藏此角色'
      visToggle.addEventListener('change', () => {
        window.panelApi.updateCharacter(id, { visible: visToggle.checked })
      })

      top.appendChild(ident)
      top.appendChild(visToggle)
      card.appendChild(top)

      // 当前状态 + 查额度/查余额快捷按钮
      const statusRow = el('div', 'char-status-row')
      const statusText = dnd
        ? '勿扰已暂停'
        : autoDnd
          ? '全屏中，已自动隐藏'
          : !cfg.visible
            ? '已隐藏'
            : status?.label || '待机中'
      statusRow.appendChild(el('span', 'status-pill', statusText))

      const qBtn = el('button', 'btn btn-small', id === 'fish' ? '查余额' : '查额度')
      qBtn.addEventListener('click', () => window.panelApi.queryQuota(id))
      statusRow.appendChild(qBtn)
      card.appendChild(statusRow)

      // 额度 / 余额区域
      const qBox = el('div', 'quota-box')
      if (id === 'claudia') {
        const cq = state.sources?.claudia?.quota
        const bars = Array.isArray(cq?.bars) ? cq.bars : []
        if (bars.length) {
          for (const b of bars.slice(0, 2)) {
            const pct = typeof b.left === 'number' ? Math.round(b.left * 100) : null
            qBox.appendChild(buildQuotaBar(b.label || '额度', pct, formatReset(b.reset), accent))
          }
        } else {
          qBox.appendChild(el('div', 'quota-unconnected', '未读取到 Claude 额度'))
        }
      } else if (id === 'gemini') {
        const gSrc = state.sources?.gemini
        const u = gSrc?.usage
        if (gSrc?.usageBusy) {
          qBox.appendChild(el('div', 'quota-unconnected', '正在查询 agy 额度…'))
        } else if (u && u.ok && (u.fiveHourLeft !== null || u.weeklyLeft !== null)) {
          qBox.appendChild(buildQuotaBar('5小时额度', u.fiveHourLeft, '', accent))
          qBox.appendChild(buildQuotaBar('本周额度', u.weeklyLeft, '', accent))
        } else if (u && !u.ok) {
          qBox.appendChild(el('div', 'quota-unconnected', u.summary || '查询失败'))
        } else {
          qBox.appendChild(el('div', 'quota-unconnected', gSrc?.exeExists ? '点击“查额度”获取 agy 额度' : '未检测到 agy.exe'))
        }
      } else {
        const fb = state.sources?.fish?.balance
        if (fb?.busy) {
          qBox.appendChild(el('div', 'quota-unconnected', '正在查询 DeepSeek 余额…'))
        } else if (fb?.ok && fb.formatted) {
          const head = el('div', 'balance-headline')
          head.appendChild(el('span', `balance-amount${fb.low ? ' low' : ''}`, fb.formatted))
          if (fb.tierLabel) {
            head.appendChild(el('span', `tag ${fb.low ? 'tag-dev' : 'tag-stage'}`, fb.tierLabel))
          }
          qBox.appendChild(head)
          let subText = fb.note || ''
          if (fb.source === 'api' && Number.isFinite(fb.toppedUp) && Number.isFinite(fb.granted)) {
            subText = `充值 ¥${fb.toppedUp.toFixed(2)} · 赠金 ¥${fb.granted.toFixed(2)}`
          }
          if (subText) qBox.appendChild(el('div', 'balance-sub', subText))
        } else if (fb?.error) {
          qBox.appendChild(el('div', 'quota-unconnected', fb.error))
        } else {
          qBox.appendChild(el('div', 'quota-unconnected', fb?.hasApiKey ? '点击“查余额”获取余额' : '请在「连接」页设置 API Key'))
        }
      }

      card.appendChild(qBox)
      grid.appendChild(card)
    }

    // 同步互动开关与频率滑杆（总览页与互动页共用）
    document.querySelectorAll('input[data-inter]').forEach(input => {
      const key = input.dataset.inter
      input.checked = Boolean(interactions[key])
    })
    const freq = Number(interactions.frequency) || 1.0
    document.querySelectorAll('input[data-inter-freq]').forEach(slider => {
      slider.value = String(freq)
    })
    $('overview-freq-val').textContent = `${freq.toFixed(1)}×`
    $('inter-freq-val').textContent = `${freq.toFixed(1)}×`
  }

  // ---- 渲染互动页 ----
  function renderInteractions() {
    if (!state.settings) return
    const { interactions } = state.settings

    const listEl = $('scenes-list')
    listEl.replaceChildren()

    const scenes = state.scenes.length
      ? state.scenes
      : [
          { id: 'delegate_theater', name: '派活小剧场', settingKey: 'delegateTheater', description: 'agy 启动时 Claudia 派活、吉米乃接活并交差领夸奖' },
          { id: 'walk_and_meet', name: '走动和偶遇', settingKey: 'walkAndMeet', description: '空闲角色走近同伴触发双人互动' },
          { id: 'poke_tease', name: '戳一个，旁边的吐槽', settingKey: 'pokeTease', description: '某角色被连点生气时旁边角色吐槽安慰' },
          { id: 'festival_together', name: '节日同框', settingKey: 'festivalTogether', description: '节日当天所有可见角色同步送祝福' },
          { id: 'quota_link', name: '额度/余额联动', settingKey: 'quotaLink', description: '额度或余额告急时同伴安慰调侃' },
          { id: 'sleep_contagion', name: '睡觉传染', settingKey: 'sleepContagion', description: '有角色睡着后其他空闲角色跟着打哈欠' },
        ]

    for (const sc of scenes) {
      const row = el('div', 'form-row')
      const label = el('div', 'form-label')
      label.appendChild(el('div', 'item-title', sc.name))
      label.appendChild(el('div', 'item-desc', sc.description || ''))

      const actions = el('div', 'scene-row-actions')
      const runBtn = el('button', 'btn btn-small', '立即上演')
      runBtn.addEventListener('click', async () => {
        runBtn.disabled = true
        try {
          const res = await window.panelApi.runScene(sc.id)
          if (res?.ok) {
            showSceneFeedback(`正在上演：${res.sceneName || sc.name}`, false)
          } else {
            showSceneFeedback(res?.reason || '当前无法上演该剧情', true)
          }
        } catch {
          showSceneFeedback('触发剧情失败', true)
        } finally {
          setTimeout(() => {
            runBtn.disabled = false
          }, 500)
        }
      })

      const toggle = document.createElement('input')
      toggle.type = 'checkbox'
      toggle.className = 'toggle'
      toggle.dataset.inter = sc.settingKey
      toggle.checked = Boolean(interactions[sc.settingKey])
      toggle.addEventListener('change', () => {
        window.panelApi.updateSettings({
          interactions: { [sc.settingKey]: toggle.checked },
        })
      })

      actions.appendChild(runBtn)
      actions.appendChild(toggle)
      row.appendChild(label)
      row.appendChild(actions)
      listEl.appendChild(row)
    }

    const freq = Number(interactions.frequency) || 1.0
    const walkPace = Number(interactions.walkPace) || 100
    const bubbleSec = Number(interactions.bubbleDurationSec) || 3.0

    $('inter-freq-slider').value = String(freq)
    $('inter-freq-val').textContent = `${freq.toFixed(1)}×`
    $('inter-walk-slider').value = String(walkPace)
    $('inter-walk-val').textContent = `${(walkPace / 100).toFixed(1)}×`
    const wanderLevel = Number.isFinite(Number(interactions.wanderLevel)) ? Number(interactions.wanderLevel) : 2
    $('inter-wander-slider').value = String(wanderLevel)
    $('inter-wander-val').textContent = WANDER_LABELS[wanderLevel] || '适中'
    $('inter-bubble-slider').value = String(bubbleSec)
    $('inter-bubble-val').textContent = `${bubbleSec.toFixed(1)} 秒`

    renderSceneHistory()
  }

  function renderSceneHistory() {
    const container = $('scene-history-list')
    if (!container) return
    container.replaceChildren()

    const list = Array.isArray(state.sceneHistory) ? state.sceneHistory : []
    if (!list.length) {
      container.appendChild(el('p', 'muted', '还没有演出记录，点击上方「立即上演」试试吧～'))
      return
    }

    for (const item of list) {
      const row = el('div', 'history-item')
      const left = el('div', 'history-left')
      left.appendChild(el('span', 'history-time', formatTime(item.time)))
      left.appendChild(el('span', 'history-scene', item.sceneName || item.sceneId))
      left.appendChild(el('span', `tag ${item.manual ? 'tag-stage' : 'tag-subtle'}`, item.manual ? '手动' : '自动'))

      const right = el('div', 'history-cast')
      for (const actor of item.cast || []) {
        const pill = el('span', 'cast-pill')
        pill.style.setProperty('--char-accent', state.characters[actor.id]?.accent || CHAR_ACCENTS[actor.id] || '#7c5ce6')
        pill.appendChild(el('span', 'dot'))
        pill.appendChild(el('span', '', actor.name || actor.id))
        right.appendChild(pill)
      }

      row.appendChild(left)
      row.appendChild(right)
      container.appendChild(row)
    }
  }

  // ---- 渲染角色子页 ----
  function renderCharacterSubTabs(containerId, activeId, onSelect) {
    const container = $(containerId)
    container.replaceChildren()
    for (const id of CHAR_IDS) {
      const cfg = state.settings?.characters?.[id]
      const accent = state.characters[id]?.accent || CHAR_ACCENTS[id]
      const btn = el('button', `seg-btn${id === activeId ? ' active' : ''}`)
      btn.style.setProperty('--char-accent', accent)
      btn.appendChild(el('span', 'dot'))
      btn.appendChild(el('span', '', cfg?.name || id))
      btn.addEventListener('click', () => onSelect(id))
      container.appendChild(btn)
    }
  }

  function renderCharacterSettings() {
    if (!state.settings) return
    const id = state.selectedCharTab
    const cfg = state.settings.characters[id]
    const meta = state.characters[id]
    const accent = meta?.accent || CHAR_ACCENTS[id]

    renderCharacterSubTabs('char-sub-tabs', id, nextId => {
      state.selectedCharTab = nextId
      renderCharacterSettings()
    })

    const card = $('char-settings-card')
    card.style.setProperty('--char-accent', accent)

    const nameInput = $('char-input-name')
    if (document.activeElement !== nameInput) {
      nameInput.value = cfg.name
    }

    $('char-toggle-visible').checked = Boolean(cfg.visible) && !state.settings.general.dnd
    $('char-range-scale').value = String(cfg.scale)
    $('char-val-scale').textContent = `${cfg.scale}%`
    $('char-toggle-sound').checked = Boolean(cfg.soundEnabled)
    $('char-sound-hint').textContent = meta?.hasAudio
      ? '开启后同步播放角色动作对应的 .m4a 音效'
      : '此角色当前素材包不含独立音效文件（开关仍会保存）'
    $('char-range-volume').value = String(cfg.volume)
    $('char-val-volume').textContent = `${cfg.volume}%`
    $('char-range-chat').value = String(cfg.chatIntervalSec)
    $('char-val-chat').textContent = `${cfg.chatIntervalSec} 秒`
    $('char-range-sleep').value = String(cfg.sleepMinutes)
    $('char-val-sleep').textContent = `${cfg.sleepMinutes} 分钟`
    $('char-pos-desc').textContent =
      Number.isFinite(cfg.x) && Number.isFinite(cfg.y)
        ? `当前已记住坐标：(${cfg.x}, ${cfg.y})`
        : '主屏右下角默认并排位置'
  }

  // ---- 渲染连接页 ----
  function renderConnections() {
    const list = $('connections-list')
    list.replaceChildren()
    const src = state.sources || {}

    // 1. Claude Code
    const c = src.claudia || {}
    const cCard = el('div', 'conn-card')
    const cHead = el('div', 'conn-header')
    const cTitle = el('div', 'conn-title')
    const cLightClass = c.fileExists ? (c.active ? 'ok' : 'warn') : ''
    cTitle.appendChild(el('span', `status-light ${cLightClass}`))
    cTitle.appendChild(el('span', '', 'Claudia ← Claude Code 状态文件'))
    cHead.appendChild(cTitle)
    const cBtn = el('button', 'btn btn-small', '读取额度')
    cBtn.addEventListener('click', () => window.panelApi.queryQuota('claudia'))
    cHead.appendChild(cBtn)
    cCard.appendChild(cHead)

    const cMeta = el('div', 'conn-meta')
    const cPathItem = el('div')
    cPathItem.appendChild(el('span', '', '状态文件：'))
    cPathItem.appendChild(el('code', '', c.statePath || '%USERPROFILE%\\.claudia\\state\\claude-state.json'))
    cMeta.appendChild(cPathItem)

    const cStateItem = el('div', '', `文件状态：${c.fileExists ? (c.active ? `活跃 (${c.state?.pose || 'working'})` : '已找到（当前空闲）') : '未找到文件'}`)
    cMeta.appendChild(cStateItem)

    const cTimeItem = el('div', '', `上次更新时间：${c.lastStateTs ? formatTime(c.lastStateTs * 1000) : formatTime(c.lastFileMtimeMs)}`)
    cMeta.appendChild(cTimeItem)

    const cQuotaText = c.quota?.bars?.length
      ? c.quota.bars.map(b => `${b.label} ${Math.round((b.left || 0) * 100)}%`).join(' / ')
      : c.quota?.text || '未读取到 claude-quota.json'
    cMeta.appendChild(el('div', '', `额度信息：${cQuotaText}`))
    cCard.appendChild(cMeta)
    list.appendChild(cCard)

    // 2. agy (Gemini)
    const g = src.gemini || {}
    const gCard = el('div', 'conn-card')
    const gHead = el('div', 'conn-header')
    const gTitle = el('div', 'conn-title')
    const gLightClass = g.exeExists ? (g.running ? 'ok' : 'warn') : ''
    gTitle.appendChild(el('span', `status-light ${gLightClass}`))
    gTitle.appendChild(el('span', '', '吉米乃 ← agy CLI'))
    gHead.appendChild(gTitle)
    const gBtn = el('button', 'btn btn-small', g.usageBusy ? '查询中…' : '立即查额度')
    gBtn.disabled = Boolean(g.usageBusy)
    gBtn.addEventListener('click', () => window.panelApi.queryQuota('gemini'))
    gHead.appendChild(gBtn)
    gCard.appendChild(gHead)

    const gMeta = el('div', 'conn-meta')
    const gPathItem = el('div')
    gPathItem.appendChild(el('span', '', '程序路径：'))
    gPathItem.appendChild(el('code', '', g.exePath || '%LOCALAPPDATA%\\agy\\bin\\agy.exe'))
    gMeta.appendChild(gPathItem)

    gMeta.appendChild(el('div', '', `路径检测：${g.exeExists ? '存在' : '未找到 agy.exe'}`))
    gMeta.appendChild(el('div', '', `进程状态：${g.running ? 'agy.exe 运行中（吉米乃工作中）' : '未在运行'}`))
    const gUsageStr = g.usage
      ? `${g.usage.summary || (g.usage.ok ? '已获取' : '失败')} (${formatTime(g.usage.checkedAt)})`
      : '尚未查询'
    gMeta.appendChild(el('div', '', `上次额度：${gUsageStr}`))
    gCard.appendChild(gMeta)
    list.appendChild(gCard)

    // 3. DeepSeek (小肥鱼)
    const f = src.fish || {}
    const fd = f.dsh || {}
    const fb = f.balance || {}
    const fCard = el('div', 'conn-card')
    const fHead = el('div', 'conn-header')
    const fTitle = el('div', 'conn-title')
    const fLightClass = fd.active || (fb.ok && fb.source === 'api') ? 'ok' : fd.dirExists || fb.ok ? 'warn' : ''
    fTitle.appendChild(el('span', `status-light ${fLightClass}`))
    fTitle.appendChild(el('span', '', '小肥鱼 ← DeepSeek Harness & 余额'))
    fHead.appendChild(fTitle)
    const fTagClass = fb.hasApiKey ? 'tag-ok' : fb.source === 'legacy-cache' ? 'tag-stage' : 'tag-subtle'
    const fTagText = fb.hasApiKey ? '已设置 Key' : fb.source === 'legacy-cache' ? '旧版缓存' : '未设置 Key'
    fHead.appendChild(el('span', `tag ${fTagClass}`, fTagText))
    fCard.appendChild(fHead)

    const fMeta = el('div', 'conn-meta')
    const fDirItem = el('div')
    fDirItem.appendChild(el('span', '', '桥接目录：'))
    fDirItem.appendChild(el('code', '', fd.bridgeDir || '%APPDATA%\\dsh-pet-bridge'))
    fMeta.appendChild(fDirItem)

    const dshStateStr = !fd.dirExists
      ? '未找到桥接目录'
      : fd.active
        ? `活跃 (${fd.pose || 'thinking'}${fd.lastTool ? ' · ' + fd.lastTool : ''})`
        : `已监听 ${fd.fileCount || 0} 个日志（当前空闲）`
    fMeta.appendChild(el('div', '', `DSH 状态：${dshStateStr}`))

    let balStr = '未查询'
    if (fb.busy) {
      balStr = '正在查询 DeepSeek 余额…'
    } else if (fb.ok && fb.formatted) {
      balStr = `${fb.formatted}${fb.tierLabel ? ' · ' + fb.tierLabel : ''}${fb.note ? '（' + fb.note + '）' : ''}`
    } else if (fb.error) {
      balStr = fb.error
    }
    fMeta.appendChild(el('div', '', `余额状态：${balStr}`))
    fMeta.appendChild(el('div', '', `最近事件/查询：${fd.lastEventTs ? formatTime(fd.lastEventTs * 1000) : formatTime(fb.checkedAt)}`))
    fCard.appendChild(fMeta)
    list.appendChild(fCard)

    renderDeepSeekConfig()
  }

  function renderDeepSeekConfig() {
    if (!state.settings) return
    const ds = state.settings.deepseek || {}
    const fb = state.sources?.fish?.balance || {}
    const hasKey = Boolean(ds.hasApiKey)

    const badge = $('ds-key-status-badge')
    if (badge) {
      badge.textContent = hasKey ? '已设置（加密保存）' : '未设置'
      badge.className = `tag ${hasKey ? 'tag-ok' : 'tag-subtle'}`
    }

    const queryBtn = $('ds-btn-query-balance')
    if (queryBtn) {
      queryBtn.disabled = Boolean(fb.busy)
      queryBtn.textContent = fb.busy ? '查询中…' : '立即查询'
    }

    const clearBtn = $('ds-btn-clear-key')
    if (clearBtn) {
      clearBtn.disabled = !hasKey
    }

    const pollMin = Number(ds.pollIntervalMin) || 30
    $('ds-poll-slider').value = String(pollMin)
    $('ds-poll-val').textContent = `${pollMin} 分钟`

    const th = ds.balanceThresholds || { full: 50, jingle: 20, normal: 10, count: 3 }
    const setNumIfNotFocused = (id, val) => {
      const inp = $(id)
      if (inp && document.activeElement !== inp) {
        inp.value = String(val)
      }
    }
    setNumIfNotFocused('ds-th-full', th.full)
    setNumIfNotFocused('ds-th-jingle', th.jingle)
    setNumIfNotFocused('ds-th-normal', th.normal)
    setNumIfNotFocused('ds-th-count', th.count)
  }

  // ---- 渲染动作库 ----
  function renderActionsCatalog() {
    if (!state.settings) return
    const id = state.selectedActionsChar
    const meta = state.characters[id]
    const accent = meta?.accent || CHAR_ACCENTS[id]
    const disabledSet = new Set(state.settings.characters[id]?.disabledIdleClips || [])
    const query = state.actionsSearch.trim().toLowerCase()

    renderCharacterSubTabs('actions-char-tabs', id, nextId => {
      state.selectedActionsChar = nextId
      renderActionsCatalog()
    })

    const mainEl = document.querySelector('.main-content')
    const savedScrollTop = mainEl ? mainEl.scrollTop : 0

    const container = $('actions-catalog-container')
    container.replaceChildren()
    container.style.setProperty('--char-accent', accent)

    const catalog = meta?.catalog || []
    let shownCount = 0

    for (const group of catalog) {
      const clips = query
        ? group.clips.filter(c => c.name.toLowerCase().includes(query) || c.id.toLowerCase().includes(query))
        : group.clips
      if (!clips.length) continue

      shownCount += clips.length
      const groupEl = el('div', 'catalog-group')
      const titleEl = el('div', 'catalog-group-title')
      titleEl.appendChild(el('span', '', group.category))
      titleEl.appendChild(el('span', 'muted', `${clips.length} 个`))
      groupEl.appendChild(titleEl)

      const grid = el('div', 'clip-grid')
      for (const clip of clips) {
        const item = el('div', 'clip-item')

        const playBtn = el('button', 'clip-play-btn')
        playBtn.appendChild(el('span', '', clip.name))
        const badge = el('span', 'clip-play-badge', '▶ 播放')
        playBtn.appendChild(badge)
        playBtn.addEventListener('click', async () => {
          item.classList.add('playing')
          badge.textContent = '播放中'
          try {
            await window.panelApi.playClip(id, clip.id)
          } catch (err) {
            console.error('[pet3:panel] 播放动作失败:', err)
          }
          setTimeout(() => {
            item.classList.remove('playing')
            badge.textContent = '▶ 播放'
          }, 1200)
        })

        const checkLabel = el('label', 'clip-mute-idle')
        const checkbox = document.createElement('input')
        checkbox.type = 'checkbox'
        checkbox.checked = disabledSet.has(clip.id)
        checkbox.addEventListener('change', () => {
          const nextSet = new Set(state.settings.characters[id].disabledIdleClips || [])
          if (checkbox.checked) nextSet.add(clip.id)
          else nextSet.delete(clip.id)
          window.panelApi.updateCharacter(id, { disabledIdleClips: Array.from(nextSet) })
        })
        checkLabel.appendChild(checkbox)
        checkLabel.appendChild(el('span', '', '不在待机中出现'))

        item.appendChild(playBtn)
        item.appendChild(checkLabel)
        grid.appendChild(item)
      }

      groupEl.appendChild(grid)
      container.appendChild(groupEl)
    }

    $('actions-count').textContent = `显示 ${shownCount} / ${meta?.clipCount || 0} 个动作`
    if (!shownCount) {
      const emptyCard = el('div', 'panel-card')
      emptyCard.appendChild(el('p', 'muted', query ? '没有匹配的动作名称。' : '该角色目录下未扫描到 .webm 动作文件。'))
      container.appendChild(emptyCard)
    }
    if (mainEl && state.activeTab === 'actions') {
      mainEl.scrollTop = savedScrollTop
    }
  }

  // ---- 渲染扩展功能与通用 ----
  function renderExtensionsAndGeneral() {
    if (!state.settings) return
    const { extensions, general, characters } = state.settings
    const extStatus = state.extensionsStatus || {}

    document.querySelectorAll('input[data-ext]').forEach(input => {
      input.checked = Boolean(extensions[input.dataset.ext])
    })

    // AI 聊天设置与后端状态
    const modelSel = $('ext-claudia-model')
    if (modelSel) modelSel.value = extensions.aiChatClaudiaModel || 'default'

    const backendsBox = $('ext-chat-backends')
    if (backendsBox) {
      backendsBox.replaceChildren()
      const chatBackends = extStatus.aiChat?.backends || {}
      const backendSubtitle = {
        claudia: 'Claude Code CLI',
        gemini: 'agy CLI',
        fish: 'DeepSeek API',
      }
      for (const id of CHAR_IDS) {
        const info = chatBackends[id] || {}
        const accent = state.characters[id]?.accent || CHAR_ACCENTS[id]
        const charName = characters?.[id]?.name || id
        const item = el('div', 'ext-backend-item')
        item.style.setProperty('--char-accent', accent)

        const top = el('div', 'ext-backend-top')
        const nameWrap = el('div', 'ext-backend-name')
        nameWrap.appendChild(el('span', 'dot'))
        nameWrap.appendChild(el('span', '', charName))
        const tagClass = info.available ? 'tag-ok' : 'tag-dev'
        const tagLabel = info.busy ? '回复中…' : info.label || '检测中'
        top.appendChild(nameWrap)
        top.appendChild(el('span', `tag ${tagClass}`, tagLabel))
        item.appendChild(top)

        const meta = el('div', 'ext-backend-meta')
        const rounds = Number(info.rounds) || 0
        meta.appendChild(el('span', '', `${backendSubtitle[id]} · ${rounds} 轮记忆`))
        const clearBtn = el('button', 'btn btn-small', '清空对话')
        clearBtn.disabled = rounds === 0
        clearBtn.addEventListener('click', () => {
          window.panelApi.clearChatHistory(id)
        })
        meta.appendChild(clearBtn)
        item.appendChild(meta)

        if (info.lastError) {
          item.appendChild(el('div', 'ext-backend-err', `上次错误：${info.lastError}`))
        }

        backendsBox.appendChild(item)
      }
    }

    // 文字识别设置与状态
    const shortcutInput = $('ext-ocr-shortcut')
    if (shortcutInput && document.activeElement !== shortcutInput) {
      shortcutInput.value = extensions.ocrShortcut || 'Ctrl+Alt+O'
    }
    const ocrLangSel = $('ext-ocr-lang')
    if (ocrLangSel) ocrLangSel.value = extensions.ocrLang || 'zh-Hans-CN'

    const ocrErrBadge = $('ext-ocr-shortcut-err')
    if (ocrErrBadge) {
      const ocrSt = extStatus.ocr || {}
      const showErr = Boolean(extensions.ocr && ocrSt.shortcutError)
      ocrErrBadge.textContent = ocrSt.shortcutError || '快捷键被占用'
      ocrErrBadge.hidden = !showErr
    }

    const ocrNowBtn = $('btn-ocr-start-now')
    if (ocrNowBtn) {
      ocrNowBtn.disabled = !extensions.ocr || Boolean(extStatus.ocr?.busy)
      ocrNowBtn.textContent = extStatus.ocr?.busy ? '识别中…' : '框选识别'
    }

    // 帧率监测设置与状态
    const fpsPosSel = $('ext-fps-position')
    if (fpsPosSel) fpsPosSel.value = extensions.fpsPosition || 'top-right'

    const fpsSt = extStatus.fpsMonitor || {}
    const fpsTag = $('ext-fps-status-tag')
    if (fpsTag) {
      fpsTag.textContent = fpsSt.statusText || (extensions.fpsMonitor ? '等待全屏程序' : '未开启')
      let cls = 'tag-subtle'
      if (fpsSt.state === 'monitoring') cls = 'tag-ok'
      else if (fpsSt.state === 'needPermission' || fpsSt.state === 'unavailable' || fpsSt.state === 'missingExe') cls = 'tag-dev'
      else if (fpsSt.state === 'waiting') cls = 'tag-stage'
      fpsTag.className = `tag ${cls}`
    }

    const permBox = $('ext-fps-perm-box')
    if (permBox) {
      permBox.hidden = !(extensions.fpsMonitor && fpsSt.state === 'needPermission')
    }
    const permCmdEl = $('ext-fps-perm-cmd')
    if (permCmdEl && fpsSt.permissionCommand) {
      permCmdEl.textContent = fpsSt.permissionCommand
    }

    // 全屏自动勿扰状态
    const autoDndSt = extStatus.autoDnd || {}
    const autoDndTag = $('ext-autodnd-status-tag')
    if (autoDndTag) {
      autoDndTag.textContent = autoDndSt.statusText || (extensions.autoDndFullscreen ? '监测中' : '未开启')
      let cls = 'tag-subtle'
      if (autoDndSt.active) cls = 'tag-dev'
      else if (extensions.autoDndFullscreen && !autoDndSt.available) cls = 'tag-dev'
      else if (extensions.autoDndFullscreen) cls = 'tag-ok'
      autoDndTag.className = `tag ${cls}`
    }

    $('gen-toggle-autostart').checked = Boolean(general.autoStart)
    $('gen-toggle-top').checked = Boolean(general.alwaysOnTop)
  }

  async function refreshMetrics() {
    try {
      const data = await window.panelApi.getAppMetrics()
      $('metrics-summary').textContent = `总内存 ${data.totalMemoryMB.toFixed(1)} MB · ${data.processCount} 个进程`

      const tbody = $('metrics-tbody')
      tbody.replaceChildren()
      for (const p of data.processes) {
        const tr = document.createElement('tr')
        tr.appendChild(el('td', '', String(p.pid)))
        tr.appendChild(el('td', '', p.name ? `${p.type} (${p.name})` : p.type))
        tr.appendChild(el('td', '', `${p.memoryMB.toFixed(1)} MB`))
        tr.appendChild(el('td', '', `${p.cpuPercent.toFixed(1)}%`))
        tbody.appendChild(tr)
      }
    } catch {
      $('metrics-summary').textContent = '获取失败'
    }
  }

  function renderAll() {
    $('sidebar-version').textContent = `v${state.version}`
    $('about-version').textContent = state.version
    renderOverview()
    renderCharacterSettings()
    renderInteractions()
    renderConnections()
    renderActionsCatalog()
    renderExtensionsAndGeneral()
  }

  // ---- 事件绑定 ----
  function bindEvents() {
    document.querySelectorAll('#sidebar-nav .nav-item').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab))
    })

    $('btn-toggle-hide-all').addEventListener('click', () => window.panelApi.toggleHideAll())
    $('btn-toggle-mute-all').addEventListener('click', () => window.panelApi.toggleMuteAll())
    $('btn-toggle-dnd').addEventListener('click', () => window.panelApi.toggleDnd())

    // 总览页的三个互动开关
    document.querySelectorAll('#tab-overview input[data-inter]').forEach(input => {
      input.addEventListener('change', () => {
        window.panelApi.updateSettings({
          interactions: { [input.dataset.inter]: input.checked },
        })
      })
    })

    document.querySelectorAll('input[data-inter-freq]').forEach(slider => {
      slider.addEventListener('input', () => {
        const val = parseFloat(slider.value)
        $('overview-freq-val').textContent = `${val.toFixed(1)}×`
        $('inter-freq-val').textContent = `${val.toFixed(1)}×`
        window.panelApi.updateSettings({ interactions: { frequency: val } })
      })
    })

    $('inter-wander-slider').addEventListener('input', e => {
      const val = Number(e.target.value)
      $('inter-wander-val').textContent = WANDER_LABELS[val] || '适中'
      window.panelApi.updateSettings({ interactions: { wanderLevel: val } })
    })

    $('inter-walk-slider').addEventListener('input', e => {
      const val = Number(e.target.value)
      $('inter-walk-val').textContent = `${(val / 100).toFixed(1)}×`
      window.panelApi.updateSettings({ interactions: { walkPace: val } })
    })

    $('inter-bubble-slider').addEventListener('input', e => {
      const val = parseFloat(e.target.value)
      $('inter-bubble-val').textContent = `${val.toFixed(1)} 秒`
      window.panelApi.updateSettings({ interactions: { bubbleDurationSec: val } })
    })

    // DeepSeek Key & 余额设置
    $('ds-btn-save-key').addEventListener('click', async () => {
      const input = $('ds-api-key-input')
      const key = (input.value || '').trim()
      if (!key) {
        showDsFeedback('请先输入 DeepSeek API Key', true)
        return
      }
      const res = await window.panelApi.saveDeepSeekKey(key)
      if (res?.ok) {
        input.value = ''
        showDsFeedback('已使用系统 safeStorage 加密保存 Key，正在查询余额…', false)
        window.panelApi.queryQuota('fish')
      } else {
        showDsFeedback(res?.error || '保存 API Key 失败', true)
      }
    })

    $('ds-btn-clear-key').addEventListener('click', async () => {
      const res = await window.panelApi.clearDeepSeekKey()
      $('ds-api-key-input').value = ''
      if (res?.ok) {
        showDsFeedback('已清除保存的 DeepSeek API Key', false)
      }
    })

    $('ds-btn-query-balance').addEventListener('click', () => {
      window.panelApi.queryQuota('fish')
    })

    $('ds-poll-slider').addEventListener('input', e => {
      const val = Number(e.target.value)
      $('ds-poll-val').textContent = `${val} 分钟`
      window.panelApi.updateSettings({ deepseek: { pollIntervalMin: val } })
    })

    const bindThreshold = (inputId, key) => {
      const inp = $(inputId)
      if (!inp) return
      inp.addEventListener('change', () => {
        const val = parseFloat(inp.value)
        if (!Number.isFinite(val) || val < 0) return
        window.panelApi.updateSettings({
          deepseek: { balanceThresholds: { [key]: val } },
        })
      })
    }
    bindThreshold('ds-th-full', 'full')
    bindThreshold('ds-th-jingle', 'jingle')
    bindThreshold('ds-th-normal', 'normal')
    bindThreshold('ds-th-count', 'count')

    // 角色页控件
    $('char-input-name').addEventListener('input', e => {
      const id = state.selectedCharTab
      const val = e.target.value
      clearTimeout(nameInputTimer)
      nameInputTimer = setTimeout(() => {
        if (val.trim()) {
          window.panelApi.updateCharacter(id, { name: val.trim() })
        }
      }, 220)
    })

    $('char-toggle-visible').addEventListener('change', e => {
      window.panelApi.updateCharacter(state.selectedCharTab, { visible: e.target.checked })
    })

    $('char-range-scale').addEventListener('input', e => {
      const val = Number(e.target.value)
      $('char-val-scale').textContent = `${val}%`
      window.panelApi.updateCharacter(state.selectedCharTab, { scale: val })
    })

    $('char-toggle-sound').addEventListener('change', e => {
      window.panelApi.updateCharacter(state.selectedCharTab, { soundEnabled: e.target.checked })
    })

    $('char-range-volume').addEventListener('input', e => {
      const val = Number(e.target.value)
      $('char-val-volume').textContent = `${val}%`
      window.panelApi.updateCharacter(state.selectedCharTab, { volume: val })
    })

    $('char-range-chat').addEventListener('input', e => {
      const val = Number(e.target.value)
      $('char-val-chat').textContent = `${val} 秒`
      window.panelApi.updateCharacter(state.selectedCharTab, { chatIntervalSec: val })
    })

    $('char-range-sleep').addEventListener('input', e => {
      const val = Number(e.target.value)
      $('char-val-sleep').textContent = `${val} 分钟`
      window.panelApi.updateCharacter(state.selectedCharTab, { sleepMinutes: val })
    })

    $('char-btn-reset-pos').addEventListener('click', () => {
      window.panelApi.resetPosition(state.selectedCharTab)
    })

    // 连接页检测
    $('btn-check-connections').addEventListener('click', async () => {
      const btn = $('btn-check-connections')
      btn.textContent = '检测中…'
      btn.disabled = true
      try {
        state.sources = await window.panelApi.checkConnections()
        renderConnections()
        renderOverview()
      } finally {
        btn.textContent = '检测'
        btn.disabled = false
      }
    })

    // 动作库搜索
    $('actions-search').addEventListener('input', e => {
      state.actionsSearch = e.target.value || ''
      renderActionsCatalog()
    })

    // 扩展功能
    document.querySelectorAll('input[data-ext]').forEach(input => {
      input.addEventListener('change', () => {
        window.panelApi.updateSettings({
          extensions: { [input.dataset.ext]: input.checked },
        })
      })
    })

    $('btn-recheck-extensions')?.addEventListener('click', async () => {
      const btn = $('btn-recheck-extensions')
      btn.disabled = true
      try {
        state.extensionsStatus = await window.panelApi.recheckExtensions()
        renderExtensionsAndGeneral()
        renderOverview()
      } finally {
        btn.disabled = false
      }
    })

    $('ext-claudia-model')?.addEventListener('change', e => {
      window.panelApi.updateSettings({
        extensions: { aiChatClaudiaModel: e.target.value },
      })
    })

    $('btn-ocr-apply-shortcut')?.addEventListener('click', () => {
      const val = ($('ext-ocr-shortcut')?.value || '').trim() || 'Ctrl+Alt+O'
      window.panelApi.updateSettings({
        extensions: { ocrShortcut: val },
      })
    })

    $('ext-ocr-shortcut')?.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault()
        $('btn-ocr-apply-shortcut')?.click()
      }
    })

    $('btn-ocr-start-now')?.addEventListener('click', () => {
      window.panelApi.startOcr()
    })

    $('ext-ocr-lang')?.addEventListener('change', e => {
      window.panelApi.updateSettings({
        extensions: { ocrLang: e.target.value },
      })
    })

    $('ext-fps-position')?.addEventListener('change', e => {
      window.panelApi.updateSettings({
        extensions: { fpsPosition: e.target.value },
      })
    })

    $('btn-fps-copy-cmd')?.addEventListener('click', async () => {
      const cmd = $('ext-fps-perm-cmd')?.textContent || ''
      if (!cmd) return
      await window.panelApi.copyText(cmd)
      const btn = $('btn-fps-copy-cmd')
      const old = btn.textContent
      btn.textContent = '已复制'
      setTimeout(() => {
        btn.textContent = old
      }, 1400)
    })

    $('btn-fps-recheck')?.addEventListener('click', async () => {
      const btn = $('btn-fps-recheck')
      btn.disabled = true
      try {
        state.extensionsStatus = await window.panelApi.recheckFps()
        renderExtensionsAndGeneral()
      } finally {
        btn.disabled = false
      }
    })

    // 通用
    $('gen-toggle-autostart').addEventListener('change', e => {
      window.panelApi.updateSettings({ general: { autoStart: e.target.checked } })
    })

    $('gen-toggle-top').addEventListener('change', e => {
      window.panelApi.updateSettings({ general: { alwaysOnTop: e.target.checked } })
    })

    // 主进程广播订阅
    window.panelApi.onSettingsChanged(nextSettings => {
      state.settings = nextSettings
      renderOverview()
      renderCharacterSettings()
      renderInteractions()
      renderDeepSeekConfig()
      renderActionsCatalog()
      renderExtensionsAndGeneral()
    })

    window.panelApi.onSourcesChanged(nextSources => {
      state.sources = nextSources
      renderOverview()
      renderConnections()
    })

    window.panelApi.onPetStatusChanged(payload => {
      if (payload && payload.id && payload.status) {
        state.statuses[payload.id] = payload.status
        renderOverview()
      }
    })

    window.panelApi.onSceneHistoryChanged(history => {
      state.sceneHistory = Array.isArray(history) ? history : []
      renderSceneHistory()
    })

    window.panelApi.onExtensionsStatusChanged(extStatus => {
      state.extensionsStatus = extStatus || null
      renderExtensionsAndGeneral()
      renderOverview()
    })
  }

  async function boot() {
    bindEvents()
    const snapshot = await window.panelApi.getSnapshot()
    state.version = snapshot.version || '0.1.0'
    state.settings = snapshot.settings
    state.sources = snapshot.sources
    state.characters = snapshot.characters || {}
    state.statuses = snapshot.statuses || {}
    state.scenes = Array.isArray(snapshot.scenes) ? snapshot.scenes : []
    state.sceneHistory = Array.isArray(snapshot.sceneHistory) ? snapshot.sceneHistory : []
    state.extensionsStatus = snapshot.extensions || null
    renderAll()

    refreshMetrics()
    metricsTimer = setInterval(() => {
      if (state.activeTab === 'general') {
        refreshMetrics()
      }
    }, 3000)

    window.addEventListener('beforeunload', () => {
      clearInterval(metricsTimer)
    })
  }

  boot().catch(err => {
    console.error('[pet3:panel] 初始化失败:', err)
  })
})()
