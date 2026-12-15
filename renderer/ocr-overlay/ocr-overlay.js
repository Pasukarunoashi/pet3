;(function () {
  'use strict'

  const backdrop = document.getElementById('backdrop')
  const selection = document.getElementById('selection')
  const sizeTag = document.getElementById('size-tag')

  let dragging = false
  let startX = 0
  let startY = 0
  let curRect = { x: 0, y: 0, width: 0, height: 0 }

  function updateBox(x2, y2) {
    const x = Math.min(startX, x2)
    const y = Math.min(startY, y2)
    const width = Math.abs(x2 - startX)
    const height = Math.abs(y2 - startY)
    curRect = { x, y, width, height }

    selection.style.left = `${x}px`
    selection.style.top = `${y}px`
    selection.style.width = `${width}px`
    selection.style.height = `${height}px`

    sizeTag.textContent = `${Math.round(width)} × ${Math.round(height)}`
    sizeTag.style.top = y < 30 ? '6px' : '-26px'
  }

  window.addEventListener('mousedown', e => {
    if (e.button === 2) {
      e.preventDefault()
      window.ocrOverlayApi.cancel()
      return
    }
    if (e.button !== 0) return
    dragging = true
    startX = e.clientX
    startY = e.clientY
    backdrop.classList.add('selecting')
    selection.hidden = false
    updateBox(e.clientX, e.clientY)
  })

  window.addEventListener('mousemove', e => {
    if (!dragging) return
    updateBox(e.clientX, e.clientY)
  })

  window.addEventListener('mouseup', e => {
    if (!dragging || e.button !== 0) return
    dragging = false
    updateBox(e.clientX, e.clientY)
    if (curRect.width < 8 || curRect.height < 8) {
      window.ocrOverlayApi.cancel()
      return
    }
    window.ocrOverlayApi.submit(curRect)
  })

  window.addEventListener('contextmenu', e => {
    e.preventDefault()
    window.ocrOverlayApi.cancel()
  })

  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.preventDefault()
      window.ocrOverlayApi.cancel()
    }
  })
})()
