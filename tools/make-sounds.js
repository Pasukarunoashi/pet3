// 生成 Claudia 和小肥鱼的音效：node tools/make-sounds.js（需要 ffmpeg，带 rubberband）
//
// 原声是 assets/gemini/audio（hunmer/aboutme-pets，CC BY-NC-SA 4.0），人声是没有台词的轻笑、哼声、叹气。
// 1. 整段变调、时长不变，得到两人各自的音色；同名动作直接用。Claudia 低 4 个半音，小肥鱼高 3 个半音，
//    三人合在一起正好是大三和弦，同台哼歌不会打架。
// 2. 没有同名原声的动作，按 RECIPES 把人声片段和合成的音效摆到时间轴上（时间对着动画画面）。
'use strict'
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')

const ROOT = path.join(__dirname, '..')
const SRC_DIR = path.join(ROOT, 'assets/gemini/audio')
const RATE = 44100
// 只移动音高、保留原来的共鸣，一次到位：连共鸣一起移或者分两次移，听起来会发闷、像花栗鼠
// 尾部先垫一段空白，不然长窗口会吃掉最后几百毫秒
const shift = n => `apad=pad_dur=1,rubberband=pitch=${Math.pow(2, n / 12).toFixed(5)}:formant=preserved:pitchq=quality:window=long:smoothing=on,atrim=end=10.03`

const CHARACTERS = {
  claudia: {
    clips: 'assets/claudia/anim',
    filter: `${shift(-4)},volume=1.5dB`,
    sfxPitch: 0.94,
  },
  fish: {
    clips: 'assets/fish',
    filter: shift(3),
    sfxPitch: 1.1,
  },
}

// ---------- 人声片段：[原声, 开始秒, 结束秒, 音量]；给多段就轮着用，免得总是同一声 ----------
const VOICES = {
  huh: [['点击回应-元气挥手', 1.6, 2.05], ['点击回应-元气挥手', 5.4, 5.85], ['拆礼物', 2.65, 3.1], ['拆礼物', 8.65, 9.1]], // 嗯？
  giggle: [['点击回应-元气挥手', 2.8, 3.45], ['抽陀螺', 4.05, 4.8], ['吃年糕', 6.65, 7.5], ['照镜子', 7.0, 8.05]], // 嘿嘿
  hihi: [['写代码', 7.35, 7.95], ['深度思考碎碎念', 6.2, 7.15], ['点击回应-元气挥手', 6.5, 7.05], ['堆雪人', 7.45, 8.1]], // 轻笑
  hmph: ['点击回应-傲娇生气', 4.45, 5.0], // 哼！
  ei: ['工作状态-雀跃庆祝', 2.85, 3.35], // 嘿！
  hai: ['工作状态-雀跃庆祝', 4.15, 4.75],
  ah: ['吃早餐', 6.45, 7.5, 0.7], // 满足地呼气
  mm: [['吃早餐', 8.85, 9.35], ['吃晚餐', 7.55, 7.98], ['放河灯v2', 7.15, 7.9], ['吃白饭', 7.4, 7.98]], // 嗯～
  slurp: ['吃早餐', 2.8, 5.4],
  yawn: ['哈欠连天', 2.1, 3.5],
  stretch: ['超大伸懒腰', 3.2, 4.4],
  shock: ['被吓一跳', 1.5, 2.0],
  ponder: ['深度思考碎碎念', 1.55, 2.4], // 唔～
  chew: ['大口吃零食', 3.7, 5.4],
  chew2: ['吃晚餐', 5.2, 7.3],
  sip: ['吃腊八粥', 5.25, 6.5], // 吸溜喝汤
  sigh: ['哈欠连天', 8.0, 9.35, 0.5],
  sad: ['余额-袋空如洗', 6.95, 8.15], // 低落地叹气
  puff: ['嘟嘴吹泡泡特效', 2.05, 3.45], // 嘟嘴吹气
  paper: ['工作状态-清点归档', 2.15, 3.25], // 翻纸
  paper2: ['工作状态-清点归档', 4.05, 5.05],
  crunchsnow: ['堆雪人', 1.25, 2.55],
}

// ---------- 合成音效：都返回 Float32Array ----------
let seed = 7
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
const noise = () => rnd() * 2 - 1
const buf = sec => new Float32Array(Math.round(sec * RATE))
const fill = (sec, fn) => {
  const b = buf(sec)
  for (let i = 0; i < b.length; i++) b[i] = fn(i / RATE, i)
  return b
}
const add = (dst, src, at, gain = 1) => {
  const o = Math.round(at * RATE)
  for (let i = 0; i < src.length && o + i < dst.length; i++) if (o + i >= 0) dst[o + i] += src[i] * gain
  return dst
}
// 带通噪声：lo/hi 可以随时间变（传函数）
function band(sec, lo, hi, env) {
  const L = typeof lo === 'function' ? lo : () => lo
  const H = typeof hi === 'function' ? hi : () => hi
  let a = 0
  let a2 = 0
  let b = 0
  let b2 = 0
  return fill(sec, t => {
    const x = noise()
    const kh = 1 - Math.exp((-2 * Math.PI * H(t)) / RATE)
    const kl = 1 - Math.exp((-2 * Math.PI * L(t)) / RATE)
    a += kh * (x - a)
    a2 += kh * (a - a2)
    b += kl * (a2 - b)
    b2 += kl * (b - b2)
    return (a2 - b2) * env(t)
  })
}
const bump = (t, len, attack = 0.3) =>
  t >= len ? 0 : t < len * attack ? Math.sin((Math.PI / 2) * (t / (len * attack))) : Math.cos((Math.PI / 2) * ((t - len * attack) / (len * (1 - attack))))
const tone = (f, sec, decay, partials) =>
  fill(sec, t => partials.reduce((s, [m, g, d = 1]) => s + g * Math.sin(2 * Math.PI * f * m * t) * Math.exp(-t * decay * d), 0) * Math.min(1, t / 0.002) * Math.min(1, (sec - t) / 0.02))

const SFX = {
  page: () => band(0.42, 1400, t => 3500 + 5000 * t, t => (bump(t, 0.16, 0.5) * 0.7 + bump(Math.max(0, t - 0.15), 0.26, 0.25) * (t > 0.15 ? 1 : 0)) * (0.75 + 0.25 * noise()) * 0.55),
  crinkle: () => band(0.5, 2200, 8000, t => (rnd() < 0.02 ? 1 : 0.18) * bump(t, 0.5) * 0.6),
  cloth: () => band(0.4, 300, 1800, t => bump(t, 0.4, 0.4) * 0.22),
  whoosh: () => band(0.4, t => 350 + 1200 * Math.sin((Math.PI * t) / 0.4), t => 1200 + 2800 * Math.sin((Math.PI * t) / 0.4), t => bump(t, 0.4, 0.45) * 0.42),
  inhale: () => band(0.9, 900, 4200, t => bump(t, 0.9, 0.7) * 0.16),
  breath: () => add(add(buf(2.6), band(1.0, 500, 2400, t => bump(t, 1.0, 0.6) * 0.1), 0), band(1.3, 350, 1500, t => bump(t, 1.3, 0.3) * 0.13), 1.2),
  wind: () => band(4.6, t => 250 + 180 * Math.sin(t * 2.1), t => 900 + 600 * Math.sin(t * 1.7 + 1), t => bump(t, 4.6, 0.35) * (0.7 + 0.3 * Math.sin(t * 5)) * 0.5),
  rub: () => band(0.45, 700, 3000, t => bump(t, 0.45, 0.5) * 0.2),
  scrape: () => band(0.4, 2500, 7500, t => bump(t, 0.4, 0.3) * (0.6 + 0.4 * Math.sin(t * 380)) * 0.42),
  step: () => add(tone(150, 0.12, 40, [[1, 0.35], [1.7, 0.15]]), band(0.06, 500, 2500, t => bump(t, 0.06, 0.1) * 0.2), 0),
  thud: () => add(tone(105, 0.3, 18, [[1, 0.55], [1.5, 0.25]]), band(0.12, 200, 1200, t => bump(t, 0.12, 0.1) * 0.35), 0),
  pat: () => add(tone(135, 0.18, 28, [[1, 0.3]]), band(0.16, 250, 1600, t => bump(t, 0.16, 0.12) * 0.32), 0),
  tap: () => tone(620, 0.09, 65, [[1, 0.28], [2.4, 0.14, 1.6]]),
  tick: () => tone(1900, 0.05, 110, [[1, 0.2], [1.63, 0.12]]),
  bead: () => tone(2300 + rnd() * 500, 0.07, 80, [[1, 0.2], [1.52, 0.14], [2.3, 0.06]]),
  clack: () => tone(780 + rnd() * 160, 0.14, 42, [[1, 0.34], [2.1, 0.18, 1.5], [3.7, 0.08, 2]]),
  woodfish: () => tone(430, 0.4, 16, [[1, 0.5], [1.98, 0.14, 1.8], [2.9, 0.07, 2.5]]),
  crack: () => add(band(0.09, 1200, 8000, t => Math.exp(-t * 55) * 1.1), tone(900, 0.06, 80, [[1, 0.2]]), 0),
  crunch: () => {
    const b = buf(0.42)
    for (let i = 0; i < 9; i++) add(b, band(0.035, 1100, 6500, t => Math.exp(-t * 90) * (0.5 + rnd() * 0.5)), rnd() * 0.32)
    return b
  },
  pop: () => fill(0.07, t => Math.sin(2 * Math.PI * (520 * t + 5200 * t * t)) * Math.exp(-t * 60) * 0.55),
  // 水泡、水滴：音高往上滑的短音
  bubble: () => {
    const f = 320 + rnd() * 380
    return fill(0.13, t => Math.sin(2 * Math.PI * (f * t + f * 4.2 * t * t)) * bump(t, 0.13, 0.15) * 0.26)
  },
  bubbles: () => [0, 0.11, 0.2, 0.36, 0.45].reduce((b, at) => add(b, SFX.bubble(), at, 0.6 + rnd() * 0.4), buf(0.7)),
  drop: () => {
    const f = 900 + rnd() * 500
    return fill(0.16, t => Math.sin(2 * Math.PI * (f * t + f * 2.4 * t * t)) * Math.exp(-t * 32) * 0.26)
  },
  splash: () => add(band(0.35, 700, 5000, t => bump(t, 0.35, 0.08) * 0.32), SFX.drop(), 0.04),
  rain: () => {
    const b = band(5.4, 1500, 6500, t => bump(t, 5.4, 0.3) * 0.11)
    for (let i = 0; i < 8; i++) add(b, SFX.drop(), 0.7 + i * 0.5 + rnd() * 0.3, 0.1 + rnd() * 0.14)
    return b
  },
  fizz: () => band(1.5, 4200, 12000, t => bump(t, 1.5, 0.05) * (0.5 + 0.5 * rnd()) * 0.4),
  shake: () => [0, 0.16, 0.32, 0.48, 0.64].reduce((b, at) => add(b, band(0.12, 1500, 7000, t => bump(t, 0.12, 0.4) * 0.26), at), buf(0.85)),
  rattle: () => {
    const b = buf(0.8)
    for (let i = 0; i < 15; i++) add(b, SFX.clack(), rnd() * 0.65, 0.25 + rnd() * 0.4)
    return b
  },
  crackle: () => {
    const b = band(3.6, 200, 900, t => bump(t, 3.6, 0.2) * 0.07)
    for (let i = 0; i < 40; i++) add(b, band(0.02, 1500, 8000, t => Math.exp(-t * 160)), rnd() * 3.4, 0.12 + rnd() * 0.4)
    return b
  },
  cicada: () => band(3.6, 3800, 5600, t => bump(t, 3.6, 0.3) * (0.55 + 0.45 * Math.sin(2 * Math.PI * 62 * t)) * (0.7 + 0.3 * Math.sin(t * 4)) * 0.2),
  purr: () =>
    [[0, 1.5, 25], [1.65, 1.2, 28], [3, 1.5, 25]].reduce((b, [at, len, hz]) => add(b, band(len, 60, 300, t => bump(t, len, 0.35) * (0.62 + 0.38 * Math.sin(2 * Math.PI * hz * t)) * 0.75), at), buf(4.6)),
  whir: () => fill(3.2, t => (Math.sin(2 * Math.PI * 190 * t + 2 * Math.sin(2 * Math.PI * 9 * t)) * 0.6 + Math.sin(2 * Math.PI * 382 * t) * 0.25) * bump(t, 3.2, 0.2) * 0.13),
  squish: () => band(0.4, 150, t => 1300 - 1800 * t, t => bump(t, 0.4, 0.35) * 0.55),
  twang: () => pluck(392, 0.5, 0.35),
  sparkle: () => [0, 0.06, 0.13, 0.19, 0.27, 0.36].reduce((b, at, i) => add(b, tone([1568, 2093, 1760, 2637, 2349, 3136][i], 0.6, 8, [[1, 0.08], [2.76, 0.025, 2]]), at), buf(1.05)),
  poof: () => add(band(0.3, 300, 2600, t => bump(t, 0.3, 0.12) * 0.4), SFX.sparkle(), 0.05, 0.6),
}
// 拨弦（Karplus-Strong）
function pluck(f, sec, gain = 0.5) {
  const n = Math.round(RATE / f)
  const line = Float32Array.from({ length: n }, noise)
  for (let k = 0; k < 4; k++) for (let i = 0; i < n; i++) line[i] = (line[i] + line[(i + 1) % n]) / 2
  return fill(sec, (t, i) => {
    const k = i % n
    const v = line[k]
    line[k] = (v + line[(k + 1) % n]) * 0.498
    return v * gain * Math.min(1, (sec - t) / 0.05)
  })
}
const NOTE = { C4: 261.6, D4: 293.7, E4: 329.6, G4: 392, A4: 440, C5: 523.3, D5: 587.3, E5: 659.3, F5: 698.5, G5: 784, A5: 880, B5: 987.8, C6: 1046.5, D6: 1174.7, E6: 1318.5 }
const melody = (notes, voice, len) => notes.reduce((b, [n, at, d]) => add(b, voice(NOTE[n], d), at), buf(len))
Object.assign(SFX, {
  musicbox: () =>
    melody(
      [['E6', 0], ['C6', 0.35], ['G5', 0.7], ['C6', 1.05], ['D6', 1.4], ['E6', 1.75], ['C6', 2.45], ['A5', 2.8], ['C6', 3.15], ['G5', 3.5], ['E5', 3.85], ['G5', 4.2], ['C6', 4.55]],
      f => tone(f, 1.3, 4, [[1, 0.17], [2.01, 0.05, 1.5], [5.4, 0.035, 5]]), 6),
  flute: () =>
    melody([['G5', 0, 0.55], ['A5', 0.55, 0.3], ['G5', 0.85, 0.5], ['E5', 1.4, 0.5], ['D5', 1.95, 0.3], ['E5', 2.25, 0.4], ['G5', 2.7, 1.1]], (f, d) => blown(f / 2, d, [[1, 0.17], [2, 0.05], [3, 0.012]]), 4),
  leafflute: () => melody([['C6', 0, 0.4], ['D6', 0.45, 0.25], ['E6', 0.72, 0.6], ['D6', 1.4, 0.3], ['C6', 1.75, 0.9]], (f, d) => blown(f, d, [[1, 0.08], [2, 0.05], [3, 0.04], [4, 0.02]]), 2.8),
  glassharp: () => melody([['C5', 0, 1.6], ['E5', 1.1, 1.6], ['G5', 2.2, 1.6], ['C6', 3.3, 2]], (f, d) => fill(d, t => Math.sin(2 * Math.PI * f * t) * (1 + 0.15 * Math.sin(2 * Math.PI * 4 * t)) * bump(t, d, 0.35) * 0.13), 5.4),
  guitar: () => {
    const b = buf(4.4)
    const chords = [['C4', 'E4', 'G4', 'C5'], ['A4', 'C5', 'E5'], ['D4', 'A4', 'D5', 'F5'], ['C4', 'G4', 'C5', 'E5']]
    chords.forEach((c, i) => c.forEach((n, k) => add(b, pluck(NOTE[n], 1.6, 0.24), i * 0.85 + k * 0.045)))
    return b
  },
})
function blown(f, d, partials) {
  let lp = 0
  return fill(d, t => {
    const vib = t > 0.15 ? 0.9 * Math.sin(2 * Math.PI * 5.2 * t) : 0
    lp += 0.25 * (noise() - lp)
    const env = Math.min(1, t / 0.05) * Math.min(1, (d - t) / 0.08)
    return (partials.reduce((s, [m, g]) => s + g * Math.sin(m * (2 * Math.PI * f * t + vib)), 0) + lp * 0.02) * env
  })
}

// ---------- 时间轴：[内容, 秒, 音量]；秒可以是数组。人声和合成音效同名空间 ----------
const RECIPES = {
  三球抛接: [['poof', 1], ['whoosh', [2.5, 3.3, 4.1, 4.9, 5.7, 6.5], 0.5], ['tap', [2.9, 3.7, 4.5, 5.3, 6.1, 6.9], 0.8], ['giggle', 7.4], ['sparkle', 8]],
  东张西望: [['cloth', [1.2, 5]], ['huh', 2.4], ['step', [3.4, 3.8], 0.6], ['huh', 6]],
  中秋赏月吃月饼: [['sparkle', 0.9], ['chew2', 3.6, 0.9], ['ah', 6.2], ['mm', 8]],
  串珠链: [['bead', [2, 2.7, 3.3, 4, 4.6, 5.3, 5.9, 6.5]], ['mm', 4.9, 0.7], ['hihi', 7.6]],
  举手遮阳偷看: [['cloth', [1, 5.4]], ['huh', 3], ['giggle', 6.8]],
  书灵现世: [['page', [1.2, 1.7]], ['sparkle', [2.2, 4.4]], ['huh', 3.3], ['giggle', 5.8], ['page', 7.8]],
  书页拍打节奏: [['page', 2.6], ['pat', [3.4, 3.8, 4.2, 4.4, 4.6, 5, 5.4, 5.8, 6, 6.2], 0.6], ['page', [3.8, 4.6, 5.4, 6.2], 0.5], ['hihi', 7.2]],
  伸脚趾: [['cloth', [1.8, 4.6]], ['stretch', 3, 0.8], ['ah', 6.2]],
  冲可可: [['poof', 0.9], ['splash', 2.4, 0.5], ['bead', [3.3, 3.7, 4.1, 4.5, 4.9], 0.6], ['puff', 5.2], ['ah', 7]],
  分巧克力: [['crinkle', 1.8], ['crack', 3.8, 0.7], ['chew2', 4.4, 0.8], ['mm', 6.8], ['hihi', 7.8]],
  刨冰屑: [['poof', 1.2], ['scrape', [2.6, 3.1, 3.6, 4.1, 4.6, 5.1]], ['giggle', 6.2], ['sparkle', 7.4]],
  剥栗子: [['crack', [2.6, 3.7], 0.6], ['crinkle', 3], ['chew', 5, 0.7], ['mm', 7.4]],
  原地专心玩魔方: [['poof', 1], ['clack', [2.6, 3, 3.3, 3.9, 4.3, 4.6, 5.2, 5.6, 6, 6.5], 0.7], ['ponder', 4.8, 0.7], ['giggle', 7.2], ['sparkle', 8]],
  原地小憩沉眠: [['yawn', 0.6, 0.6], ['breath', [3.4, 6.4]]],
  原地敲击桌面互动: [['tap', [2.6, 2.8, 3, 3.6, 3.8, 4, 4.8, 5, 5.2, 6]], ['mm', 4.2, 0.7], ['hihi', 7]],
  原地踏雪: [['crunchsnow', [1.8, 3.4, 5.2]], ['giggle', 4.7], ['ah', 7]],
  叠叠乐: [['clack', [2.4, 3.6, 4.8]], ['ponder', 3.9, 0.7], ['shock', 5.6, 0.5], ['hihi', 7]],
  听蝉: [['cicada', [1, 4.2]], ['huh', 2.6, 0.8], ['mm', 6.4]],
  吸布丁: [['poof', 0.9], ['slurp', 2.8, 0.8], ['mm', 5.9], ['hihi', 7.4]],
  吹叶笛: [['cloth', 1.4], ['leafflute', 3.2], ['hihi', 7.2]],
  吹笛子: [['cloth', 1.6], ['flute', 3], ['mm', 7.8]],
  吹蒲公英: [['inhale', 1.6], ['puff', [2.5, 4.2]], ['sparkle', 4.6, 0.7], ['giggle', 6.2]],
  咬指甲: [['tick', [2.6, 2.9, 3.2, 3.8, 4.1, 4.4], 0.8], ['ponder', 5.2]],
  咬脆饼: [['poof', 0.8, 0.6], ['crunch', [3, 3.9, 4.8]], ['mm', 5.8], ['giggle', 7]],
  啃玉米: [['crunch', [2.4, 2.9, 3.5, 4.1, 4.9, 5.5, 6.1], 0.7], ['mm', 7]],
  喝汤吹凉: [['puff', [1.6, 3]], ['sip', 4.6], ['ah', 6.6]],
  '小侦探-放大镜': [['poof', 0.5], ['huh', 2], ['step', [3, 3.4], 0.5], ['ponder', 4.2], ['giggle', 6]],
  '工作状态-垂头叹气冒汗': [['sad', 2.4, 0.9], ['sigh', 5.6]],
  弹玻璃杯沿: [['glassharp', 2.2], ['hihi', 7.8]],
  弹空气吉他: [['guitar', 2.8], ['giggle', 7.4]],
  弹空气吉他v3: [['guitar', 2.6], ['giggle', 7]],
  弹脑门: [['clack', 3.2], ['shock', 3.35, 0.6], ['hmph', 5.4, 0.8]],
  '得意-叉腰': [['cloth', 0.8], ['hmph', 1.8, 0.8], ['sparkle', 2.8], ['giggle', 3.3]],
  '忙不过来-抱书摞': [['thud', [0.9, 1.2]], ['ponder', 1.9], ['step', [2.8, 3.1, 3.5, 3.9], 0.7], ['sigh', 4.4]],
  '忙碌-左右看': [['cloth', [0.9, 2.2, 3.4]], ['huh', 1.4], ['step', [2.6, 2.9], 0.6], ['huh', 3.8]],
  戳泡泡纸: [['pop', [2.8, 3.4, 3.9, 4.5, 4.8, 5.3, 5.9, 6.1]], ['giggle', 6.7]],
  手摇八音盒: [['tick', [1.8, 2, 2.2], 0.6], ['musicbox', 2.6], ['mm', 8.4, 0.7]],
  打水漂: [['cloth', 2], ['ei', 3.2, 0.7], ['whoosh', 3.4], ['splash', [4.6, 5.1, 5.5, 5.8], 0.7], ['giggle', 6.6]],
  抓痒: [['rub', [2.4, 2.8, 3.2, 3.6, 4, 4.4]], ['ah', 5.4]],
  抖空竹: [['poof', 0.9], ['hai', 2, 0.7], ['whir', 2.6], ['clack', [4.2, 5.6], 0.6], ['giggle', 7]],
  抖腿: [['step', [2.8, 3, 3.2, 3.4, 3.6, 4.4, 4.6, 4.8, 5, 5.2], 0.45], ['mm', 6.2, 0.8]],
  折小纸船: [['crinkle', [1.8, 2.6]], ['paper', 3.4, 0.8], ['paper2', 4.7, 0.8], ['hihi', 6.4]],
  抛帽接帽: [['poof', 0.8], ['whoosh', [1.9, 4.8]], ['pat', [3.4, 5.8], 0.7], ['giggle', 6.6], ['sparkle', 8]],
  抛接小苹果: [['poof', 0.9], ['whoosh', [2.5, 3.6, 4.7], 0.7], ['pat', [3.2, 4.3, 5.5], 0.7], ['giggle', 6.2]],
  '抱Clawd-书飘蹭蹭': [['sparkle', 0.6], ['giggle', 1.5], ['cloth', [2.4, 3.4, 4.4]], ['mm', 3], ['hihi', 5.2], ['sparkle', 6]],
  抱暖手炉: [['breath', 2, 1.2], ['ah', 4.4], ['mm', 6.8]],
  拍枕头: [['poof', 1], ['pat', [2.4, 2.9, 3.4, 3.9, 4.4]], ['yawn', 5.6, 0.7]],
  拨算盘珠: [['poof', 0.9, 0.6], ['bead', [2, 2.2, 2.4, 2.9, 3.1, 3.6, 3.8, 4, 4.5, 4.7, 5.3, 5.5, 5.7, 6.2]], ['ponder', 4, 0.6], ['hihi', 7]],
  挑鱼刺: [['tick', [2.4, 3, 3.6, 4.4]], ['ponder', 3.8, 0.7], ['chew2', 5, 0.8], ['mm', 7.4]],
  捏陶土: [['squish', [2.2, 2.9, 3.6, 4.3, 5, 5.7]], ['ponder', 4.6, 0.6], ['hihi', 6.8]],
  捏饭团: [['pat', [2.2, 2.7, 3.2, 3.7, 4.2], 0.7], ['sparkle', 5], ['mm', 6.2]],
  掌心接雪花: [['sparkle', [1, 2.6], 0.5], ['huh', 3.4, 0.7], ['breath', 4.4], ['hihi', 6.8]],
  接雨滴: [['rain', 1.6], ['giggle', 5], ['mm', 7.6]],
  掰手指: [['tick', [2.4, 3.2, 4, 4.8]], ['mm', 3.5, 0.5], ['ponder', 5.6]],
  揉眼睛: [['rub', [2, 2.5, 3], 0.5], ['yawn', 3.8, 0.8], ['mm', 6.8, 0.7]],
  搓手哈气取暖: [['rub', [1.8, 2.2, 2.6, 3]], ['puff', 3.6], ['rub', [5, 5.4, 5.8]], ['ah', 6.8]],
  摇汽水瓶: [['shake', [2.2, 3.2]], ['pop', 4.6, 1.3], ['fizz', 4.65], ['shock', 4.9, 0.4], ['giggle', 6.4]],
  摇骰盅: [['rattle', [1.8, 2.5, 3.2, 3.9]], ['rattle', 4.6, 0.5], ['thud', 5.4, 1.2], ['huh', 6.3], ['hihi', 7.4]],
  摸肚子: [['rub', [2.2, 3, 3.8], 0.6], ['mm', 3.4], ['ah', 5.8]],
  撑透明小伞: [['cloth', 1.8], ['whoosh', 3.4, 1.2], ['rain', 3.4, 0.8], ['hihi', 6], ['mm', 8, 0.7]],
  撸猫: [['purr', 2.6], ['cloth', [3, 4, 5, 6], 0.7], ['giggle', 4.4], ['mm', 7.2]],
  敲木鱼: [['woodfish', [2.2, 3, 3.8, 4.6, 5.4, 6.2, 7]], ['mm', 7.8, 0.7]],
  '有事问你-举手': [['cloth', 0.8], ['huh', 1.4], ['hai', 2.4, 0.8]],
  '查资料-扫读翻页': [['paper', 1.3], ['paper2', 2.7], ['ponder', 3.3, 0.7], ['paper', 4.4]],
  '派活-分身帮手': [['sparkle', 1.6], ['hai', 2.4, 0.8], ['step', [3.2, 3.4, 3.6, 3.8, 5, 5.2, 5.4], 0.5], ['giggle', 6.2], ['sparkle', 8]],
  '点击回应-挠痒咯咯笑': [['giggle', [1.2, 2.3, 3.6]], ['hihi', 4.9], ['mm', 6.6]],
  烤红薯: [['crackle', [1.4, 3.4]], ['puff', 5.4], ['mm', 7]],
  甩手甩水: [['whoosh', [3.6, 4.1, 4.6], 0.7], ['drop', [3.8, 4, 4.3, 4.6, 4.9, 5.3]], ['hihi', 6.4]],
  '看书-翻页': [['paper', 1.3], ['mm', 3.4, 0.7], ['paper2', 5.2]],
  磨墨: [['rub', [2.2, 2.8, 3.4, 4, 4.6, 5.2, 5.8], 0.8], ['mm', 6.8]],
  '累了-叹气垂书': [['sigh', 0.7], ['pat', 2.4], ['sad', 3.6, 0.8]],
  编草蚱蜢: [['crinkle', [1.8, 2.7, 3.6, 4.5], 0.7], ['ponder', 3.9, 0.6], ['giggle', 6.4]],
  翻花绳: [['twang', [2.4, 3.6, 4.8]], ['huh', 5.4], ['hihi', 7]],
  舀蜂蜜v2: [['squish', [2.2, 3], 0.7], ['bead', [3.6, 4], 0.6], ['mm', 5], ['ah', 6.8]],
  被风吹乱发型: [['wind', 1], ['shock', 2.1, 0.6], ['ponder', 5.8], ['cloth', [6.6, 7.2]]],
  踢毽子: [['ei', 2, 0.7], ['pat', [2.6, 3.5, 4.4, 5.3, 6.2], 0.8], ['bead', [2.65, 3.55, 4.45, 5.35, 6.25], 0.6], ['giggle', 7]],
  踩影子: [['step', [2.4, 3.2, 4, 4.8, 6]], ['ei', 3.1, 0.6], ['giggle', 5.1], ['hihi', 7]],
  转伞: [['whoosh', 2.6, 1.2], ['whoosh', [3.6, 4.2, 4.8, 5.4, 6], 0.5], ['hihi', 6.8]],
  转手腕: [['cloth', [1.8, 2.6, 3.4]], ['stretch', 4, 0.6], ['ah', 6]],
  转盘子: [['poof', 0.8], ['hai', 1.8, 0.7], ['whir', 2.4, 0.8], ['sparkle', 4.2, 0.6], ['giggle', 6.6]],
  转笔: [['whoosh', [2.4, 3, 3.6, 4.8, 5.4], 0.4], ['tick', [2.7, 3.3, 3.9, 5.1, 5.7]], ['ponder', 4, 0.7], ['mm', 6.6]],
  '道歉-鞠躬挠头': [['cloth', 0.7], ['sad', 1.3], ['rub', [4.8, 5.1], 0.6], ['huh', 5.6, 0.7]],
  闻咖啡豆: [['rattle', 1.8, 0.6], ['inhale', 3.4, 1.4], ['ah', 4.6], ['mm', 7]],
}
// 只是名字不同、动作一样：直接用那一段原声
const ALIAS = {
  优雅裙摆舞: '优雅猫耳娘舞', 优雅女仆舞: '优雅猫耳娘舞', 淑女屈膝礼: '猫耳娘屈膝礼仪', 女仆屈膝礼仪: '猫耳娘屈膝礼仪',
  吹泡泡特效: '嘟嘴吹泡泡特效', 鲸鱼吐泡泡特效: '嘟嘴吹泡泡特效', 深度思考碎碎念v4: '深度思考碎碎念', 被落叶淹没v2: '被落叶淹没',
  装点圣诞树v2: '装点圣诞树', 装点圣诞树v3: '装点圣诞树', 左转奔跑: '原地左转奔跑', 漂浮踏步: '原地漂浮踏步',
  放河灯: '放河灯v2', 用鲸鱼尾巴拍打地面: '用蓬松紫色猫尾拍打地面', 蓝鲸现世: '星星精灵现世',
}
// 各自的小标志：小肥鱼冒水泡，Claudia 翻一下书
const EXTRAS = {
  fish: [
    [/^(点击回应-|工作状态-思考|深度思考|悠闲哼歌|鲸鱼吐泡泡|蓝鲸现世|用鲸鱼尾巴)/, [['bubbles', 0.5, 0.6]]],
    [/屈膝礼/, [['cloth', [1.2, 3.4, 6]], ['hihi', 5]]]],
  claudia: [
    [/屈膝礼/, [['cloth', [1.2, 3.4, 6]], ['hihi', 5]]], // 原声只有极轻的衣料声
  ],
}
// 点击回应和庆祝最常听到：两人按性格各编一套，不用同一段原声变调（节奏一样，听着像同一个人开了变声器）
const OWN = {
  claudia: {
    '点击回应-元气挥手': [['paper', 0.8, 0.5], ['mm', 1.9], ['cloth', [2.6, 5.4]], ['hihi', 4.2], ['ah', 6.6, 0.8]],
    '点击回应-开心跃动': [['cloth', 1.6], ['huh', 2.2], ['whoosh', 4.5, 0.6], ['sparkle', 4.9], ['hihi', 5.3], ['mm', 7.2]],
    '点击回应-害羞惊讶': [['shock', 1.8, 0.7], ['paper', 2.6, 0.5], ['ponder', 3.7], ['cloth', 5], ['hihi', 6.3, 0.8]],
    '点击回应-傲娇生气': [['sigh', 1.4], ['cloth', 3.4], ['hmph', 4.2, 0.8], ['page', 6.8, 0.5]],
    '工作状态-雀跃庆祝': [['cloth', 1.8], ['ei', 2.9, 0.6], ['sparkle', [3.4, 5], 0.55], ['giggle', 4.2], ['mm', 6.4]],
  },
  fish: {
    '点击回应-元气挥手': [['hai', 1.6], ['cloth', [2.4, 3, 3.6, 4.2], 0.7], ['giggle', 2.8], ['ei', 4.4, 0.8], ['giggle', 6]],
    '点击回应-开心跃动': [['ei', 1], ['pat', 1.4, 0.7], ['huh', 2.2], ['ei', 3.8], ['pop', [4, 4.3, 4.6, 5]], ['giggle', [4.8, 6.4]], ['pat', 6, 0.7]],
    '点击回应-害羞惊讶': [['shock', 1, 0.65], ['cloth', [1.6, 4]], ['ponder', 2.6], ['huh', 4.4, 0.8], ['giggle', 5.8, 0.8]],
    '点击回应-傲娇生气': [['hmph', 1], ['cloth', 1.6], ['step', [2.8, 3.1], 0.8], ['hmph', 4.4], ['ponder', 6.4, 0.7]],
    '工作状态-雀跃庆祝': [['hai', 1.2], ['whoosh', 2.4, 0.6], ['ei', 2.9], ['bubbles', 3.2], ['sparkle', 4], ['giggle', [4.4, 6]]],
  },
}
const SILENT = new Set(['待机呼吸休闲'])

// ---------- 读写 ----------
function ffmpeg(args, input) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-v', 'error', '-y', ...args], { windowsHide: true })
    const out = []
    let err = ''
    p.stdout.on('data', d => out.push(d))
    p.stderr.on('data', d => (err += d))
    p.on('error', reject)
    p.on('close', code => (code ? reject(new Error(err || `ffmpeg ${code}`)) : resolve(Buffer.concat(out))))
    p.stdin.on('error', () => {})
    p.stdin.end(input)
  })
}
async function decode(file, filter) {
  const b = await ffmpeg(['-i', file, '-ac', '1', '-ar', String(RATE), ...(filter ? ['-af', filter] : []), '-f', 'f32le', '-'])
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~3)))
}
async function pool(items, size, fn) {
  const queue = [...items]
  await Promise.all(Array.from({ length: size }, async () => {
    while (queue.length) await fn(queue.shift())
  }))
}
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(path.join(d, e.name)) : [e.name]))
const names = (list, ext) => [...new Set(list.filter(f => f.endsWith(ext)).map(f => f.slice(0, -ext.length)))]

function resample(src, ratio) {
  const out = new Float32Array(Math.floor(src.length / ratio))
  for (let i = 0; i < out.length; i++) {
    const x = i * ratio
    const k = Math.floor(x)
    out[i] = src[k] + ((src[k + 1] ?? 0) - src[k]) * (x - k)
  }
  return out
}
// 拼出来的内容稀疏，整体会偏轻：往平均 -32dB 提，最多提 maxDb；只提不压
function level(out, maxDb) {
  let sum = 0
  for (const x of out) sum += x * x
  const db = 10 * Math.log10(sum / out.length + 1e-9)
  const gain = Math.pow(10, Math.min(maxDb, Math.max(0, -32 - db)) / 20)
  for (let i = 0; i < out.length; i++) out[i] *= gain
}
function place(out, items, voices, sfxPitch) {
  const used = {}
  for (const [name, at, gain = 1] of items) {
    for (const t of [].concat(at)) {
      let part
      if (VOICES[name]) {
        const takes = Array.isArray(VOICES[name][0]) ? VOICES[name] : [VOICES[name]]
        used[name] = used[name] ?? Math.floor(rnd() * takes.length)
        const [src, a, b, vol = 1] = takes[used[name]++ % takes.length]
        part = voices.get(src).slice(Math.round(a * RATE), Math.round(b * RATE))
        // 各段原声录得有轻有响，先拉到同一个峰值
        const peak = part.reduce((m, x) => Math.max(m, Math.abs(x)), 0.02)
        const fin = 0.02 * RATE
        const fout = 0.08 * RATE
        for (let i = 0; i < part.length; i++) part[i] *= (vol * 0.26 / peak) * Math.min(1, i / fin, (part.length - i) / fout)
      } else if (SFX[name]) part = resample(SFX[name](), sfxPitch)
      else throw new Error(`没有这个音效：${name}`)
      add(out, part, t, gain)
    }
  }
}

async function main() {
  const only = process.argv.slice(2)
  const sources = names(fs.readdirSync(SRC_DIR), '.m4a')
  for (const [id, cfg] of Object.entries(CHARACTERS)) {
    if (only.length && !only.includes(id)) continue
    const outDir = path.join(ROOT, 'assets', id, 'audio')
    fs.mkdirSync(outDir, { recursive: true })
    const voices = new Map()
    await pool(sources, 8, async n => voices.set(n, await decode(path.join(SRC_DIR, `${n}.m4a`), cfg.filter)))
    const made = { 原声变调: 0, 拼接: 0 }
    const silent = []
    await pool(names(walk(path.join(ROOT, cfg.clips)), '.webm'), 8, async clip => {
      const own = OWN[id][clip]
      const src = own ? null : voices.has(clip) ? clip : ALIAS[clip]
      const recipe = own || RECIPES[clip]
      if (SILENT.has(clip) || (!src && !recipe)) return silent.push(clip)
      seed = 7 + [...clip].reduce((s, c) => s + c.codePointAt(0), 0) // 每次生成结果一致
      const out = src ? Float32Array.from(voices.get(src)) : buf(10)
      if (!src) place(out, recipe, voices, cfg.sfxPitch)
      for (const [re, items] of EXTRAS[id]) if (re.test(clip)) place(out, items, voices, cfg.sfxPitch)
      level(out, src ? 0 : 5)
      made[src ? '原声变调' : '拼接']++
      await ffmpeg(['-f', 'f32le', '-ar', String(RATE), '-ac', '1', '-i', '-', '-af', 'alimiter=limit=0.89:level=false', '-c:a', 'aac', '-b:a', '80k', '-movflags', '+faststart', path.join(outDir, `${clip}.m4a`)], Buffer.from(out.buffer))
    })
    console.log(id, made, '没有声音：', silent.join('、') || '无')
  }
}
main().catch(err => {
  console.error(err)
  process.exit(1)
})
