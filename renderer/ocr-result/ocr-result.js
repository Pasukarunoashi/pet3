;(function () {
  'use strict'

  const noticeEl = document.getElementById('notice')
  const textEl = document.getElementById('ocr-text')
  const copyBtn = document.getElementById('btn-copy')
  const askBtn = document.getElementById('btn-ask')
  const askHintEl = document.getElementById('ask-hint')
  const closeBtn = document.getElementById('btn-close')
  const xBtn = document.getElementById('btn-x')

  let currentCharId = 'gemini'
  let currentCharName = '吉米乃'
  let aiChatEnabled = false

  function updateAskButtonState() {
    const hasText = Boolean((textEl.value || '').trim())
    askBtn.textContent = `让${currentCharName}解释/翻译`
    askBtn.disabled = !aiChatEnabled || !hasText
    askBtn.title = aiChatEnabled ? `交给 ${currentCharName} 简要解释或翻译` : '请先在面板「扩展功能」页开启 AI 聊天'
    askHintEl.hidden = aiChatEnabled
  }

  function applyData(data) {
    if (!data || typeof data !== 'object') return
    currentCharId = data.charId || 'gemini'
    currentCharName = data.charName || '吉米乃'
    aiChatEnabled = Boolean(data.aiChatEnabled)

    if (typeof data.accent === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(data.accent)) {
      document.documentElement.style.setProperty('--accent', data.accent)
    }

    textEl.value = typeof data.text === 'string' ? data.text : ''
    noticeEl.textContent = data.notice || ''
    noticeEl.classList.toggle('err', data.ok === false)
    updateAskButtonState()
  }

  window.ocrResultApi.onData(applyData)

  textEl.addEventListener('input', () => {
    updateAskButtonState()
  })

  copyBtn.addEventListener('click', async () => {
    const val = textEl.value || ''
    if (!val.trim()) return
    await window.ocrResultApi.copy(val)
    const old = copyBtn.textContent
    copyBtn.textContent = '已复制'
    setTimeout(() => {
      copyBtn.textContent = old
    }, 1200)
  })

  askBtn.addEventListener('click', async () => {
    if (!aiChatEnabled) return
    const val = (textEl.value || '').trim()
    if (!val) return
    askBtn.disabled = true
    const res = await window.ocrResultApi.askAi(currentCharId, val)
    if (res?.ok) {
      window.ocrResultApi.close()
    } else {
      noticeEl.textContent = res?.error || '发送给 AI 聊天失败'
      noticeEl.classList.add('err')
      updateAskButtonState()
    }
  })

  closeBtn.addEventListener('click', () => window.ocrResultApi.close())
  xBtn.addEventListener('click', () => window.ocrResultApi.close())

  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.preventDefault()
      window.ocrResultApi.close()
    }
  })
})()
