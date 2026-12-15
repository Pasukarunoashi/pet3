'use strict'

/**
 * 解析 `agy.exe usage` 命令输出，提取 5 小时额度与周额度的剩余百分比。
 * 兼容 ANSI 转义色码、JSON 输出、常见英文/中文表格与多行输出，并在未知格式时回退展示精简原文。
 */

function stripAnsi(text) {
  return String(text || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '')
}

function clampPct(n) {
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(100, Math.round(n)))
}

function extractPercentFromText(text) {
  const str = String(text || '')
  const remMatch =
    str.match(/(\d+(?:\.\d+)?)\s*%\s*(?:remaining|left|available|剩余|可用)/i) ||
    str.match(/(?:remaining|left|available|剩余|可用)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*%/i)
  if (remMatch) {
    return clampPct(parseFloat(remMatch[1]))
  }

  const usedMatch =
    str.match(/(\d+(?:\.\d+)?)\s*%\s*(?:used|consumed|spent|已用|使用|消耗)/i) ||
    str.match(/(?:used|consumed|spent|已用|使用|消耗)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*%/i)
  if (usedMatch) {
    return clampPct(100 - parseFloat(usedMatch[1]))
  }

  const bareMatch = str.match(/(\d+(?:\.\d+)?)\s*%/)
  if (bareMatch) {
    const val = parseFloat(bareMatch[1])
    if (/\b(?:used|usage)\b|已用|消耗/i.test(str) && !/\b(?:remaining|left)\b|剩余/i.test(str)) {
      return clampPct(100 - val)
    }
    return clampPct(val)
  }

  return null
}

function tryParseJson(clean) {
  const trimmed = clean.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null
  let data
  try {
    data = JSON.parse(trimmed)
  } catch {
    return null
  }

  let weeklyLeft = null
  let fiveHourLeft = null

  function walk(node, pathKey = '') {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) walk(item, pathKey)
      return
    }

    const label = String(node.label || node.name || node.window || node.period || pathKey || '')
    const isWeekly = /(?:week|7\s*d|7\s*day|周)/i.test(label)
    const isFiveHour = /(?:5\s*h|5\s*hour|five.?hour|5\s*小时|session)/i.test(label)

    const pickRemaining = obj => {
      for (const k of ['remainingPercent', 'remaining_percent', 'leftPercent', 'left_percent', 'remainingPct', 'remaining', 'left']) {
        if (typeof obj[k] === 'number' && Number.isFinite(obj[k])) {
          return obj[k] <= 1 && obj[k] >= 0 ? clampPct(obj[k] * 100) : clampPct(obj[k])
        }
      }
      for (const k of ['usedPercent', 'used_percent', 'usedPct', 'utilization', 'used']) {
        if (typeof obj[k] === 'number' && Number.isFinite(obj[k])) {
          const pct = obj[k] <= 1 && obj[k] >= 0 ? obj[k] * 100 : obj[k]
          return clampPct(100 - pct)
        }
      }
      return null
    }

    if (isWeekly && weeklyLeft === null) {
      const pct = pickRemaining(node)
      if (pct !== null) weeklyLeft = pct
    }
    if (isFiveHour && fiveHourLeft === null) {
      const pct = pickRemaining(node)
      if (pct !== null) fiveHourLeft = pct
    }

    for (const [k, v] of Object.entries(node)) {
      if (typeof v === 'object' && v !== null) {
        walk(v, `${pathKey}.${k}`)
      } else if (typeof v === 'number' || typeof v === 'string') {
        const fullKey = `${pathKey}.${k}`
        if (weeklyLeft === null && /(?:week|7d|周)/i.test(fullKey)) {
          const parsed = typeof v === 'number' ? (v <= 1 && v >= 0 ? clampPct(v * 100) : clampPct(v)) : extractPercentFromText(v)
          if (parsed !== null) {
            weeklyLeft = /used|已用/i.test(fullKey) && !/rem|left|剩余/i.test(fullKey) ? clampPct(100 - parsed) : parsed
          }
        }
        if (fiveHourLeft === null && /(?:5h|5_?hour|five_?hour|5小时)/i.test(fullKey)) {
          const parsed = typeof v === 'number' ? (v <= 1 && v >= 0 ? clampPct(v * 100) : clampPct(v)) : extractPercentFromText(v)
          if (parsed !== null) {
            fiveHourLeft = /used|已用/i.test(fullKey) && !/rem|left|剩余/i.test(fullKey) ? clampPct(100 - parsed) : parsed
          }
        }
      }
    }
  }

  walk(data)
  if (weeklyLeft === null && fiveHourLeft === null) return null
  return { weeklyLeft, fiveHourLeft }
}

function parseAgyUsage(rawOutput) {
  const clean = stripAnsi(rawOutput).trim()
  if (!clean) {
    return {
      ok: false,
      weeklyLeft: null,
      fiveHourLeft: null,
      minLeft: null,
      summary: '没有拿到额度数据呢…',
    }
  }

  let weeklyLeft = null
  let fiveHourLeft = null

  const jsonHit = tryParseJson(clean)
  if (jsonHit) {
    weeklyLeft = jsonHit.weeklyLeft
    fiveHourLeft = jsonHit.fiveHourLeft
  }

  const lines = clean
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)

  const weeklyRe = /(?:weekly|week|7[\s-]*day|7d|本周|周额度|每周)/i
  const fiveHourRe = /(?:5[\s-]*hour|5[\s-]*hr|5h\b|five[\s-]*hour|5\s*小时|短期|会话)/i

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const nextLine = lines[i + 1] || ''

    if (fiveHourLeft === null && fiveHourRe.test(line)) {
      let pct = extractPercentFromText(line)
      if (pct === null && nextLine && !weeklyRe.test(nextLine)) {
        pct = extractPercentFromText(nextLine)
      }
      if (pct !== null) fiveHourLeft = pct
    }

    if (weeklyLeft === null && weeklyRe.test(line)) {
      let pct = extractPercentFromText(line)
      if (pct === null && nextLine && !fiveHourRe.test(nextLine)) {
        pct = extractPercentFromText(nextLine)
      }
      if (pct !== null) weeklyLeft = pct
    }
  }

  const parts = []
  if (fiveHourLeft !== null) parts.push(`5小时剩余 ${fiveHourLeft}%`)
  if (weeklyLeft !== null) parts.push(`周额度剩余 ${weeklyLeft}%`)

  if (parts.length > 0) {
    const nums = [fiveHourLeft, weeklyLeft].filter(v => v !== null)
    const minLeft = Math.min(...nums)
    return {
      ok: true,
      weeklyLeft,
      fiveHourLeft,
      minLeft,
      summary: parts.join(' ｜ '),
    }
  }

  const pctLines = lines.filter(l => /\d+(?:\.\d+)?\s*%/.test(l))
  if (pctLines.length > 0) {
    const extracted = pctLines
      .slice(0, 2)
      .map(l => l.replace(/\s+/g, ' ').slice(0, 36))
      .join('\n')
    const pcts = pctLines.map(extractPercentFromText).filter(v => v !== null)
    return {
      ok: true,
      weeklyLeft: null,
      fiveHourLeft: null,
      minLeft: pcts.length ? Math.min(...pcts) : null,
      summary: extracted,
    }
  }

  const fallback = lines.slice(0, 2).join(' ').replace(/\s+/g, ' ').slice(0, 68)
  return {
    ok: true,
    weeklyLeft: null,
    fiveHourLeft: null,
    minLeft: null,
    summary: fallback || '已查询，但没解析出百分比～',
  }
}

module.exports = {
  stripAnsi,
  parseAgyUsage,
}
