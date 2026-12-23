/**
 * 通用双缓冲透明 WebM 视频播放器 + 裁剪/命中换算 + 音效同步
 * - 每个窗口最多两个 <video> 元素叠放，后台缓冲就绪后再无缝切换，无闪烁、无黑帧
 * - 支持 loop / once / from-to / cycle / exit 分段播放（帧号 ÷ fps = 秒）
 * - 支持按 crop 像素区域裁剪并等比缩放至窗口大小，不变形
 * - 载入失败自动回退至 idle，不崩溃
 * - 支持同名 .m4a 音效同步播放与即时停止
 */
;(function (root) {
  'use strict'

  const LOAD_TIMEOUT_MS = 4500
  const SEEK_TIMEOUT_MS = 380
  const TRANSITION_MS = 140

  function encodeRelPath(relPath) {
    return String(relPath || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .split('/')
      .filter(Boolean)
      .map(seg => encodeURIComponent(seg))
      .join('/')
  }

  function clipBaseName(relPath) {
    const clean = String(relPath || '').replace(/\\/g, '/')
    const idx = clean.lastIndexOf('/')
    return idx >= 0 ? clean.slice(idx + 1) : clean
  }

  function frameToTime(frame, fps) {
    if (!Number.isFinite(frame) || frame <= 0) return 0
    return (frame + 0.02) / Math.max(1, fps)
  }

  class VideoPlayer {
    constructor(options = {}) {
      this.stageEl = options.stageEl
      this.viewportEl = options.viewportEl
      this.videos = Array.isArray(options.videos) ? options.videos.slice(0, 2) : []
      this.character = options.character || {}
      this.assetRootPrefix = options.assetRootPrefix || '../../'

      this.canvasW = Number(this.character.canvas?.[0]) || 640
      this.canvasH = Number(this.character.canvas?.[1]) || 360
      this.defaultFps = Number(this.character.fps) || 12

      const crop = Array.isArray(this.character.crop) && this.character.crop.length === 4
        ? this.character.crop
        : [140, 0, 500, 360]
      this.crop = {
        x0: Number(crop[0]) || 0,
        y0: Number(crop[1]) || 0,
        x1: Number(crop[2]) || this.canvasW,
        y1: Number(crop[3]) || this.canvasH,
      }
      this.cropW = Math.max(1, this.crop.x1 - this.crop.x0)
      this.cropH = Math.max(1, this.crop.y1 - this.crop.y0)

      this.hitboxes = Array.isArray(this.character.hitbox) && this.character.hitbox.length
        ? this.character.hitbox
        : [[200, 40, 440, 330]]

      this.noMirrorSet = new Set(Array.isArray(this.character.noMirror) ? this.character.noMirror : [])
      this.audioDir = this.character.audioDir || null
      this.audioSet = new Set(Array.isArray(this.character.audioIds) ? this.character.audioIds : [])
      this.idleClip = this.character.poses?.idle?.clips?.[0] || ''

      this.soundEnabled = Boolean(options.soundEnabled)
      this.volume = Number.isFinite(options.volume) ? Math.max(0, Math.min(1, options.volume)) : 0.65
      this.audioEl = null
      this._audioPlayedAt = new Map()

      this.activeVideo = null
      this.activeClip = null
      this.currentSpec = null
      this.currentFrame = 0
      this.mirrored = false
      this.playToken = 0
      this.destroyed = false

      this._standbyCleanup = null
      this._pauseOutgoingTimer = null
      this._frameHandle = null
      this._frameMode = null
      this._scale = 1
      this._layout = { vpLeft: 0, vpTop: 0, vpW: 1, vpH: 1, scale: 1 }

      for (const v of this.videos) {
        v.muted = true
        v.playsInline = true
        v.preload = 'auto'
        v.loop = false
        v.addEventListener('error', () => {
          if (this.destroyed) return
          if (v === this.activeVideo && this.currentSpec) {
            this._handlePlaybackError(this.currentSpec)
          }
        })
        v.addEventListener('ended', () => {
          if (this.destroyed) return
          if (v === this.activeVideo && this.currentSpec) {
            const keepWatching = this._checkFrame(v, this.currentSpec)
            if (keepWatching && this.activeVideo === v && this.currentSpec) {
              this._scheduleFrameWatch()
            }
          }
        })
      }

      this._resizeObserver = null
      if (this.stageEl && typeof ResizeObserver !== 'undefined') {
        this._resizeObserver = new ResizeObserver(() => this.updateLayout())
        this._resizeObserver.observe(this.stageEl)
      }
      this.updateLayout()
    }

    buildVideoUrl(clip) {
      const dir = String(this.character.assetDir || '').replace(/^\/+|\/+$/g, '')
      return `${this.assetRootPrefix}${encodeRelPath(`${dir}/${clip}.webm`)}`
    }

    buildAudioUrl(clip) {
      if (!this.audioDir) return null
      const base = clipBaseName(clip)
      if (!this.audioSet.has(base)) return null
      const dir = String(this.audioDir).replace(/^\/+|\/+$/g, '')
      return `${this.assetRootPrefix}${encodeRelPath(`${dir}/${base}.m4a`)}`
    }

    updateLayout() {
      if (!this.stageEl || !this.viewportEl) return
      const rect = this.stageEl.getBoundingClientRect()
      const sw = rect.width || this.stageEl.clientWidth || 260
      const sh = rect.height || this.stageEl.clientHeight || 240
      const scale = Math.min(sw / this.cropW, sh / this.cropH)
      const vpW = this.cropW * scale
      const vpH = this.cropH * scale
      const vpLeft = (sw - vpW) / 2
      const vpTop = sh - vpH

      this._scale = scale
      this._layout = { vpLeft, vpTop, vpW, vpH, scale }

      this.viewportEl.style.width = `${vpW}px`
      this.viewportEl.style.height = `${vpH}px`
      this.viewportEl.style.left = `${vpLeft}px`
      this.viewportEl.style.top = `${vpTop}px`

      const vidW = this.canvasW * scale
      const vidH = this.canvasH * scale
      const vidLeft = -this.crop.x0 * scale
      const vidTop = -this.crop.y0 * scale

      for (const v of this.videos) {
        v.style.width = `${vidW}px`
        v.style.height = `${vidH}px`
        v.style.left = `${vidLeft}px`
        v.style.top = `${vidTop}px`
      }
    }

    setMirror(mirrored) {
      this.mirrored = Boolean(mirrored)
      this._applyMirrorTransform()
    }

    _applyMirrorTransform() {
      if (!this.viewportEl) return
      const base = clipBaseName(this.activeClip || '')
      const allow = this.mirrored && !this.noMirrorSet.has(base)
      this.viewportEl.style.transform = allow ? 'scaleX(-1)' : ''
    }

    hitTest(clientX, clientY) {
      if (!this.viewportEl) return false
      const rect = this.viewportEl.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) {
        return false
      }

      const scale = rect.width / this.cropW
      if (!Number.isFinite(scale) || scale <= 0) return false

      const localX = clientX - rect.left
      const localY = clientY - rect.top
      const isVisuallyMirrored = Boolean(
        this.viewportEl.style.transform && this.viewportEl.style.transform.includes('-1')
      )
      const effLocalX = isVisuallyMirrored ? rect.width - localX : localX
      const cx = this.crop.x0 + effLocalX / scale
      const cy = this.crop.y0 + localY / scale

      for (const box of this.hitboxes) {
        if (!Array.isArray(box) || box.length < 4) continue
        if (cx >= box[0] && cx <= box[2] && cy >= box[1] && cy <= box[3]) {
          return true
        }
      }
      return false
    }

    setSoundConfig({ enabled, volume }) {
      if (enabled !== undefined) {
        this.soundEnabled = Boolean(enabled)
      }
      if (volume !== undefined && Number.isFinite(Number(volume))) {
        this.volume = Math.max(0, Math.min(1, Number(volume)))
      }
      if (!this.soundEnabled) {
        this.stopAudio()
      } else if (this.audioEl) {
        this.audioEl.volume = this.volume
      }
    }

    stopAudio() {
      if (!this.audioEl) return
      try {
        this.audioEl.pause()
        this.audioEl.currentTime = 0
        this.audioEl.removeAttribute('src')
        this.audioEl.load()
      } catch {
        // 忽略音频重置异常
      }
    }

    // offsetSec：画面从第几秒开始，声音也从那里开始
    // onceGapMs：给了就只响一遍（不跟着画面循环），并且这么久之内同一段不重复
    _playAudioFor(clip, loop, offsetSec = 0, onceGapMs = null) {
      this.stopAudio()
      if (!this.soundEnabled || !clip) return
      const url = this.buildAudioUrl(clip)
      if (!url) return
      const once = onceGapMs !== null
      if (once) {
        const now = Date.now()
        if (now - (this._audioPlayedAt.get(clip) || 0) < onceGapMs) return
        this._audioPlayedAt.set(clip, now)
      }

      if (!this.audioEl) {
        this.audioEl = new Audio()
      }
      this.audioEl.volume = this.volume
      this.audioEl.loop = Boolean(loop) && !once
      this.audioEl.src = url
      if (offsetSec > 0.05) this.audioEl.currentTime = offsetSec
      try {
        const p = this.audioEl.play()
        if (p && typeof p.catch === 'function') p.catch(() => {})
      } catch {
        // 忽略自动播放限制
      }
    }

    _cancelStandbyLoad() {
      if (typeof this._standbyCleanup === 'function') {
        this._standbyCleanup()
        this._standbyCleanup = null
      }
    }

    _stopFrameWatch() {
      if (this._frameHandle === null) return
      if (this._frameMode === 'rvfc' && this.activeVideo && typeof this.activeVideo.cancelVideoFrameCallback === 'function') {
        try {
          this.activeVideo.cancelVideoFrameCallback(this._frameHandle)
        } catch {
          // 忽略
        }
      } else if (this._frameMode === 'raf') {
        cancelAnimationFrame(this._frameHandle)
      }
      this._frameHandle = null
      this._frameMode = null
    }

    _scheduleFrameWatch() {
      this._stopFrameWatch()
      if (this.destroyed || !this.activeVideo || !this.currentSpec) return
      const v = this.activeVideo
      const spec = this.currentSpec
      const onTick = () => {
        this._frameHandle = null
        this._frameMode = null
        if (this.destroyed || this.activeVideo !== v || this.currentSpec !== spec) return
        const keepWatching = this._checkFrame(v, spec)
        if (keepWatching && this.activeVideo === v && this.currentSpec === spec) {
          this._scheduleFrameWatch()
        }
      }

      if (typeof v.requestVideoFrameCallback === 'function') {
        this._frameMode = 'rvfc'
        this._frameHandle = v.requestVideoFrameCallback(onTick)
      } else {
        this._frameMode = 'raf'
        this._frameHandle = requestAnimationFrame(onTick)
      }
    }

    _checkFrame(v, spec) {
      const fps = spec.fps
      const curTime = v.currentTime
      const curFrame = curTime * fps
      this.currentFrame = Math.floor(curFrame + 1e-3)

      const hasTo = Number.isFinite(spec.to)
      const endFrame = hasTo ? spec.to + 0.85 : null

      if (spec.cycle) {
        if (curFrame >= spec.cycle[1] + 0.85 || v.ended) {
          v.currentTime = frameToTime(spec.cycle[0], fps)
          if (v.paused) v.play().catch(() => {})
        }
        return true
      }

      if (spec.loop) {
        if ((endFrame !== null && curFrame >= endFrame) || v.ended) {
          v.currentTime = frameToTime(spec.from, fps)
          if (v.paused) v.play().catch(() => {})
        }
        return true
      }

      // 单次播放或收尾段（exit）
      if ((endFrame !== null && curFrame >= endFrame) || v.ended) {
        v.pause()
        const cb = spec.onComplete
        spec.onComplete = null
        if (typeof cb === 'function') {
          cb()
        }
        return false
      }

      if (v.paused && !v.ended && v.readyState >= 2) {
        v.play().catch(() => {})
      }
      return true
    }

    _handlePlaybackError(spec) {
      if (this.destroyed) return
      const clip = spec?.clip
      console.warn('[pet3:video] 视频播放失败，尝试回退待机:', clip)
      if (typeof spec?.onFallback === 'function') {
        const fb = spec.onFallback
        spec.onFallback = null
        fb(clip)
      }
      if (!spec?.isFallback && this.idleClip && clip !== this.idleClip) {
        this.play({
          clip: this.idleClip,
          loop: true,
          isFallback: true,
        })
      }
    }

    play(options = {}) {
      if (this.destroyed) return
      const clip = options.clip || this.idleClip
      if (!clip) return

      const fps = Number(options.fps) || this.defaultFps
      const from = Number.isFinite(Number(options.from)) ? Math.max(0, Number(options.from)) : 0
      // 注意 Number(null) 是 0：没给 to 时不能当成“播到第 0 帧”
      const to = options.to !== null && options.to !== undefined && Number.isFinite(Number(options.to))
        ? Number(options.to)
        : Number.isFinite(Number(options.frames))
          ? Number(options.frames) - 1
          : null
      const cycle =
        Array.isArray(options.cycle) && options.cycle.length === 2
          ? [Number(options.cycle[0]), Number(options.cycle[1])]
          : null
      const loop = Boolean(options.loop) && !cycle
      const rate = Number.isFinite(Number(options.rate)) && Number(options.rate) > 0 ? Number(options.rate) : 1

      const spec = {
        clip,
        fps,
        from,
        to,
        cycle,
        loop,
        rate,
        onComplete: typeof options.onComplete === 'function' ? options.onComplete : null,
        onReady: typeof options.onReady === 'function' ? options.onReady : null,
        onFallback: typeof options.onFallback === 'function' ? options.onFallback : null,
        isFallback: Boolean(options.isFallback),
        onceGapMs: Number.isFinite(options.audioOnceGapMs) ? options.audioOnceGapMs : null,
        muted: Boolean(options.muted),
      }

      const token = ++this.playToken
      this._cancelStandbyLoad()
      this.stopAudio()

      // 同片段复用当前可见 <video>（用于 exit 收尾段或重播当前动作，零闪烁）
      if (
        options.reuseActive &&
        this.activeVideo &&
        this.activeClip === clip &&
        this.activeVideo.readyState >= 2 &&
        !this.activeVideo.error
      ) {
        const v = this.activeVideo
        this._stopFrameWatch()
        this.currentSpec = spec
        v.playbackRate = rate
        if (!options.keepCurrentTime) {
          v.currentTime = frameToTime(from, fps)
        }
        v.play().catch(() => {})
        this._applyMirrorTransform()
        const audioFrom = options.keepCurrentTime ? v.currentTime : frameToTime(from, fps)
        if (!spec.muted) this._playAudioFor(clip, loop || Boolean(cycle), audioFrom, spec.onceGapMs)
        this._scheduleFrameWatch()
        if (spec.onReady) spec.onReady(clip)
        return
      }

      const standby = this.videos.find(v => v !== this.activeVideo) || this.videos[0]
      if (!standby) return

      const url = this.buildVideoUrl(clip)
      clearTimeout(this._pauseOutgoingTimer)

      let finished = false
      let loadTimer = null
      let seekTimer = null

      const cleanup = () => {
        clearTimeout(loadTimer)
        clearTimeout(seekTimer)
        standby.removeEventListener('loadeddata', onLoaded)
        standby.removeEventListener('seeked', onSeeked)
        standby.removeEventListener('error', onError)
      }

      this._standbyCleanup = cleanup

      const commitSwap = () => {
        if (finished || this.destroyed || token !== this.playToken) return
        finished = true
        cleanup()
        if (this._standbyCleanup === cleanup) this._standbyCleanup = null

        const prev = this.activeVideo
        this._stopFrameWatch()
        this.activeVideo = standby
        this.activeClip = clip
        this.currentSpec = spec
        this.currentFrame = from
        this._applyMirrorTransform()

        standby.playbackRate = rate
        standby.classList.add('on')
        if (prev && prev !== standby) {
          prev.classList.remove('on')
          this._pauseOutgoingTimer = setTimeout(() => {
            if (prev !== this.activeVideo) {
              try {
                prev.pause()
              } catch {
                // 忽略
              }
            }
          }, TRANSITION_MS)
        }

        if (!spec.muted) this._playAudioFor(clip, loop || Boolean(cycle), frameToTime(from, fps), spec.onceGapMs)
        this._scheduleFrameWatch()
        if (spec.onReady) spec.onReady(clip)
      }

      const startPlayAndSwap = () => {
        if (finished || this.destroyed || token !== this.playToken) return
        standby.playbackRate = rate
        const p = standby.play()
        const reveal = () => {
          if (finished || this.destroyed || token !== this.playToken) return
          if (typeof standby.requestVideoFrameCallback === 'function') {
            standby.requestVideoFrameCallback(() => commitSwap())
            // 若页面不可见时 rVFC 暂缓，使用短兜底避免卡死
            seekTimer = setTimeout(commitSwap, 160)
          } else {
            requestAnimationFrame(() => commitSwap())
          }
        }

        if (p && typeof p.then === 'function') {
          p.then(reveal, () => commitSwap())
        } else {
          reveal()
        }
      }

      const onSeeked = () => {
        clearTimeout(seekTimer)
        standby.removeEventListener('seeked', onSeeked)
        startPlayAndSwap()
      }

      const onLoaded = () => {
        clearTimeout(loadTimer)
        standby.removeEventListener('loadeddata', onLoaded)
        if (finished || this.destroyed || token !== this.playToken) return

        const targetTime = frameToTime(from, fps)
        if (Math.abs(standby.currentTime - targetTime) <= 0.025) {
          startPlayAndSwap()
        } else {
          standby.addEventListener('seeked', onSeeked)
          try {
            standby.currentTime = targetTime
          } catch {
            startPlayAndSwap()
            return
          }
          seekTimer = setTimeout(onSeeked, SEEK_TIMEOUT_MS)
        }
      }

      const onError = () => {
        if (finished || this.destroyed || token !== this.playToken) return
        finished = true
        cleanup()
        if (this._standbyCleanup === cleanup) this._standbyCleanup = null
        this._handlePlaybackError(spec)
      }

      loadTimer = setTimeout(onError, LOAD_TIMEOUT_MS)
      standby.addEventListener('error', onError)

      const sameUrl = standby.getAttribute('data-url') === url
      if (sameUrl && standby.readyState >= 2 && !standby.error) {
        onLoaded()
      } else {
        standby.addEventListener('loadeddata', onLoaded)
        standby.setAttribute('data-url', url)
        standby.src = url
        standby.load()
      }
    }

    playExit(exitSpec, poseSpec, rate = 1, onDone) {
      if (!exitSpec || !this.activeClip) {
        if (typeof onDone === 'function') onDone()
        return false
      }
      const fps = Number(poseSpec?.fps) || this.defaultFps
      const exitFrom = Number(exitSpec.from) || 0
      const exitTo = Number.isFinite(Number(exitSpec.to))
        ? Number(exitSpec.to)
        : Number.isFinite(Number(poseSpec?.frames))
          ? Number(poseSpec.frames) - 1
          : null

      const keepCurrent = Boolean(exitSpec.continue) && this.currentFrame < exitFrom

      this.play({
        clip: this.activeClip,
        fps,
        from: keepCurrent ? this.currentFrame : exitFrom,
        to: exitTo,
        loop: false,
        cycle: null,
        rate,
        reuseActive: true,
        keepCurrentTime: keepCurrent,
        muted: (this.currentSpec?.onceGapMs ?? null) !== null, // 只响一遍的动作，收尾时不再出声
        onComplete: onDone,
        onFallback: onDone,
      })
      return true
    }

    destroy() {
      this.destroyed = true
      this.playToken++
      this._cancelStandbyLoad()
      this._stopFrameWatch()
      clearTimeout(this._pauseOutgoingTimer)
      this.stopAudio()
      if (this._resizeObserver) {
        this._resizeObserver.disconnect()
        this._resizeObserver = null
      }
      for (const v of this.videos) {
        try {
          v.pause()
          v.removeAttribute('src')
          v.load()
        } catch {
          // 忽略
        }
      }
      this.activeVideo = null
      this.currentSpec = null
    }
  }

  root.PetVideoPlayer = {
    VideoPlayer,
  }
})(typeof window !== 'undefined' ? window : globalThis)
