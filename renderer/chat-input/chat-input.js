;(function () {
  'use strict'

  const params = new URLSearchParams(window.location.search)
  const name = (params.get('name') || '桌宠').slice(0, 24)
  const accent = params.get('accent') || '#7c5ce6'
  const isBusy = params.get('busy') === '1'

  if (/^#[0-9a-fA-F]{3,8}$/.test(accent)) {
    document.documentElement.style.setProperty('--accent', accent)
  }

  const labelEl = document.getElementById('char-label')
  const inputEl = document.getElementById('chat-input')
  const sendBtn = document.getElementById('btn-send')

  labelEl.textContent = `和 ${name} 聊天`
  inputEl.placeholder = isBusy ? `${name} 正在思考上一句，请稍候…` : `对 ${name} 说点什么…`
  if (isBusy) {
    inputEl.disabled = true
    sendBtn.disabled = true
  }

  let submitted = false

  async function submit() {
    if (submitted || isBusy) return
    const text = (inputEl.value || '').trim().slice(0, 2000)
    if (!text) return
    submitted = true
    inputEl.disabled = true
    sendBtn.disabled = true
    try {
      await window.chatInputApi.send(text)
    } finally {
      window.chatInputApi.close()
    }
  }

  sendBtn.addEventListener('click', () => submit())

  inputEl.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      submit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      window.chatInputApi.close()
    }
  })

  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.preventDefault()
      window.chatInputApi.close()
    }
  })

  window.addEventListener('DOMContentLoaded', () => {
    if (!isBusy) inputEl.focus()
  })
  setTimeout(() => {
    if (!isBusy) inputEl.focus()
  }, 40)
})()
