;(function () {
  'use strict'

  const $ = id => document.getElementById(id)
  const DRAG_THRESHOLD_PX = 5
  const DOUBLE_CLICK_DELAY_MS = 250

  const params = new URLSearchParams(window.location.search)
  const requestedId = params.get('id') || 'claudia'

  let charId = requestedId
  let character = null
  let player = null
  let controller = null

  let bubbleTimer = null
  let bubbleHover = false
  let bubbleRemainingMs = 0
  let bubbleDeadline = 0
  let aiChatEnabled = false
  let pendingClickTimer = null
  let isDragging = false
  let isQuitting = false
  let lastIgnoreMouse = true

  function scheduleBubbleHide(ms) {
    clearTimeout(bubbleTimer)
    bubbleTimer = null
    if (ms <= 0) return
    bubbleRemainingMs = ms
    bubbleDeadline = Date.now() + ms
    if (bubbleHover) return
    bubbleTimer = setTimeout(() => {
      bubbleTimer = null
      bubbleRemainingMs = 0
      $('bubble')?.classList.add('hide')
    }, ms)
  }

  function say(text, durationMs = 4500) {
    const bubble = $('bubble')
    const content = $('bubble-content')
    clearTimeout(bubbleTimer)
    bubbleTimer = null
    bubbleRemainingMs = 0
    if (!text) {
      bubble.classList.add('hide')
      bubble.classList.remove('long')
      if (content) content.textContent = ''
      return
    }
    const str = String(text)
    if (content) {
      content.textContent = str
      content.scrollTop = 0
    } else {
      bubble.textContent = str
    }
    bubble.classList.toggle('long', str.length > 28)
    bubble.classList.remove('hide')
    if (durationMs > 0) {
      scheduleBubbleHide(durationMs)
    }
  }

  function isPointInBubble(clientX, clientY) {
    const bubble = $('bubble')
    if (!bubble || bubble.classList.contains('hide')) return false
    const rect = bubble.getBoundingClientRect()
    return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom
  }

  function isPointOnPet(clientX, clientY) {
    return Boolean(player && player.hitTest(clientX, clientY))
  }

  function setupPointerInteractions() {
    let pointerDown = false
    let activePointerId = null
    let startX = 0
    let startY = 0
    let dragStarted = false
    const rootEl = document.documentElement
    const bubbleEl = $('bubble')

    if (bubbleEl) {
      bubbleEl.addEventListener('mouseenter', () => {
        bubbleHover = true
        if (bubbleTimer) {
          clearTimeout(bubbleTimer)
          bubbleTimer = null
          bubbleRemainingMs = Math.max(1200, bubbleDeadline - Date.now())
        }
      })
      bubbleEl.addEventListener('mouseleave', () => {
        bubbleHover = false
        if (!bubbleEl.classList.contains('hide') && bubbleRemainingMs > 0) {
          scheduleBubbleHide(bubbleRemainingMs)
        }
      })
    }

    function cancelPendingClick() {
      if (pendingClickTimer) {
        clearTimeout(pendingClickTimer)
        pendingClickTimer = null
      }
    }

    function fireSingleClick() {
      window.petApi.reportEvent({ type: 'click' })
      controller?.handleClick()
    }

    function updateIgnoreMouse(ignore) {
      if (isDragging || pointerDown) ignore = false
      if (ignore === lastIgnoreMouse) return
      lastIgnoreMouse = ignore
      window.petApi.setIgnoreMouse(ignore)
    }

    window.addEventListener('mousemove', e => {
      if (isDragging || pointerDown) return
      const overPet = isPointOnPet(e.clientX, e.clientY)
      const overBubble = isPointInBubble(e.clientX, e.clientY)
      rootEl.classList.toggle('over-pet', overPet)
      updateIgnoreMouse(!(overPet || overBubble))
    })

    document.addEventListener('mouseleave', () => {
      rootEl.classList.remove('over-pet')
      if (!isDragging && !pointerDown) updateIgnoreMouse(true)
    })

    function finishPointer(cancelled = false) {
      if (!pointerDown) return
      const wasDrag = dragStarted
      pointerDown = false
      dragStarted = false
      rootEl.classList.remove('pressing')

      if (activePointerId !== null) {
        try {
          rootEl.releasePointerCapture(activePointerId)
        } catch {
          // 忽略已释放
        }
        activePointerId = null
      }

      if (wasDrag) {
        cancelPendingClick()
        isDragging = false
        rootEl.classList.remove('dragging')
        window.petApi.endDrag()
        controller?.handleDragEnd()
      } else if (!cancelled) {
        if (aiChatEnabled) {
          // 双击打开聊天窗：单击延迟 250ms 判定，双击时取消单击反应，避免同时触发两次单击
          if (pendingClickTimer) {
            cancelPendingClick()
            window.petApi.openChat()
          } else {
            pendingClickTimer = setTimeout(() => {
              pendingClickTimer = null
              fireSingleClick()
            }, DOUBLE_CLICK_DELAY_MS)
          }
        } else {
          fireSingleClick()
        }
      } else {
        cancelPendingClick()
      }
    }

    window.addEventListener('pointerdown', e => {
      if (e.button !== 0 || isQuitting) return
      if (!isPointOnPet(e.clientX, e.clientY)) return
      pointerDown = true
      dragStarted = false
      activePointerId = e.pointerId
      startX = e.clientX
      startY = e.clientY
      rootEl.classList.add('pressing')
      try {
        rootEl.setPointerCapture(e.pointerId)
      } catch {
        // 忽略
      }
    })

    window.addEventListener('pointermove', e => {
      if (!pointerDown || e.pointerId !== activePointerId) return
      if (!dragStarted) {
        const dx = e.clientX - startX
        const dy = e.clientY - startY
        if (Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
          cancelPendingClick()
          dragStarted = true
          isDragging = true
          rootEl.classList.add('dragging')
          window.petApi.startDrag()
          controller?.handleDragStart()
        }
      }
      if (dragStarted) {
        window.petApi.moveDrag()
      }
    })

    window.addEventListener('pointerup', e => {
      if (!pointerDown || e.pointerId !== activePointerId) return
      finishPointer(false)
    })

    window.addEventListener('pointercancel', () => finishPointer(true))
    window.addEventListener('blur', () => {
      if (pointerDown) finishPointer(true)
    })

    window.addEventListener('contextmenu', e => {
      if (!isPointOnPet(e.clientX, e.clientY) && !isPointInBubble(e.clientX, e.clientY)) return
      e.preventDefault()
      cancelPendingClick()
      window.petApi.showContextMenu()
    })
  }

  function setupMainEvents() {
    window.petApi.onSettingsChanged(nextSettings => {
      aiChatEnabled = Boolean(nextSettings?.extensions?.aiChat)
      const charCfg = nextSettings?.characters?.[charId]
      if (charCfg?.name) {
        document.title = charCfg.name
      }
      controller?.applySettings(nextSettings)
    })

    window.petApi.onRuntimeState(payload => {
      if (payload && payload.autoDnd !== undefined) {
        controller?.setAutoDnd(Boolean(payload.autoDnd))
      }
      if (payload && payload.quiet !== undefined) {
        controller?.setQuiet(Boolean(payload.quiet))
      }
    })

    window.petApi.onReminder(payload => {
      controller?.handleReminder(payload)
    })

    window.petApi.onChatState(payload => {
      controller?.handleChatState(payload)
    })

    window.petApi.onExternalState(payload => {
      controller?.handleExternalState(payload)
    })

    window.petApi.onQuotaLoading(() => {
      controller?.handleQuotaLoading()
    })

    window.petApi.onQuotaResult(result => {
      controller?.handleQuotaResult(result)
    })

    window.petApi.onPlayClip(payload => {
      if (payload && payload.clip) {
        controller?.playClipDirect(payload.clip)
      }
    })

    window.petApi.onSceneHold(payload => {
      controller?.holdForScene(payload)
    })

    window.petApi.onSceneRelease(payload => {
      controller?.releaseFromScene(payload)
    })

    window.petApi.onSceneFace(payload => {
      if (payload && (payload.dir === 'left' || payload.dir === 'right')) {
        controller?.setSceneFace(payload.dir)
      }
    })

    window.petApi.onSceneSay(payload => {
      controller?.saySceneLine(payload)
    })

    window.petApi.onScenePlay(payload => {
      controller?.playSceneDirective(payload)
    })

    window.petApi.onSceneWalkExit(payload => {
      controller?.exitSceneWalk(payload)
    })

    window.petApi.onFarewell(() => {
      isQuitting = true
      $('impact')?.classList.add('m-leave')
      controller?.handleFarewell()
    })

    window.addEventListener('beforeunload', () => {
      controller?.destroy()
      player?.destroy()
    })
  }

  async function boot() {
    const initData = await window.petApi.getInit(requestedId)
    charId = initData.id
    character = initData.character
    const settings = initData.settings
    const charSettings = settings.characters[charId]
    const initialAutoDnd = Boolean(initData.runtime?.autoDnd)
    aiChatEnabled = Boolean(settings.extensions?.aiChat)

    document.title = charSettings?.name || character.name || charId
    document.documentElement.style.setProperty('--accent', character.accent || '#7c5ce6')

    player = new window.PetVideoPlayer.VideoPlayer({
      stageEl: $('stage'),
      viewportEl: $('video-viewport'),
      videos: [$('video-a'), $('video-b')],
      character,
      assetRootPrefix: '../../',
      soundEnabled: Boolean(charSettings?.soundEnabled) && !settings.general?.dnd && !initialAutoDnd,
      volume: (Number(charSettings?.volume) || 65) / 100,
    })

    controller = new window.PetPoses.PoseController({
      id: charId,
      character,
      player,
      settings,
      autoDnd: initialAutoDnd,
      quiet: Boolean(initData.runtime?.quiet),
      impactEl: $('impact'),
      say,
      onStatus: status => window.petApi.reportStatus(status),
      onEvent: payload => window.petApi.reportEvent(payload),
      onSceneClipEnded: payload => window.petApi.reportSceneClipEnded(payload),
    })

    setupPointerInteractions()
    setupMainEvents()
    controller.start()

    // 若启动时外部状态已经处于活跃工作态，立即同步
    const src = initData.sources
    if (charId === 'claudia' && src?.claudia?.active && src.claudia.state?.pose) {
      controller.handleExternalState({ source: 'claude-code', ...src.claudia.state })
    } else if (charId === 'gemini' && src?.gemini?.running) {
      controller.handleExternalState({ source: 'gemini-work', running: true })
    } else if (charId === 'fish' && src?.fish?.dsh?.active && src.fish.dsh.pose) {
      controller.handleExternalState({ source: 'dsh', pose: src.fish.dsh.pose, event: src.fish.dsh.lastEvent })
    }
  }

  boot().catch(err => {
    console.error('[pet3:pet] 初始化失败:', err)
  })
})()
