;(function () {
  'use strict'

  const textEl = document.getElementById('fps-text')

  window.fpsOverlayApi.onUpdate(payload => {
    if (!payload || typeof payload !== 'object') return
    const fps = Number.isFinite(Number(payload.fps)) ? Math.round(Number(payload.fps)) : '--'
    const low1 = Number.isFinite(Number(payload.low1)) ? Math.round(Number(payload.low1)) : '--'
    textEl.textContent = `FPS ${fps} · 1% ${low1}`
  })
})()
