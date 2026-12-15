'use strict'

/**
 * 与 renderer/shared/poses.js 一致的公历/农历节日判断工具，供主进程导演触发「节日同框」。
 */

const FESTIVALS = [
  { id: 'newyear', name: '元旦', pose: 'fest_newyear', calendar: 'solar', month: 1, day: 1, daysBefore: 1, daysAfter: 2 },
  { id: 'spring', name: '春节', pose: 'fest_spring', calendar: 'lunar', month: 1, day: 1, daysBefore: 2, daysAfter: 7 },
  { id: 'lantern', name: '元宵节', pose: 'fest_lantern', calendar: 'lunar', month: 1, day: 15, daysBefore: 2, daysAfter: 2 },
  { id: 'dragonboat', name: '端午节', pose: 'fest_dragonboat', calendar: 'lunar', month: 5, day: 5, daysBefore: 2, daysAfter: 2 },
  { id: 'qixi', name: '七夕', pose: 'fest_qixi', calendar: 'lunar', month: 7, day: 7, daysBefore: 2, daysAfter: 2 },
  { id: 'midautumn', name: '中秋节', pose: 'fest_midautumn', calendar: 'lunar', month: 8, day: 15, daysBefore: 3, daysAfter: 2 },
  { id: 'chongyang', name: '重阳节', pose: 'fest_chongyang', calendar: 'lunar', month: 9, day: 9, daysBefore: 2, daysAfter: 2 },
  { id: 'halloween', name: '万圣节', pose: 'fest_halloween', calendar: 'solar', month: 10, day: 31, daysBefore: 3, daysAfter: 2 },
  { id: 'christmas', name: '圣诞节', pose: 'fest_christmas', calendar: 'solar', month: 12, day: 25, daysBefore: 3, daysAfter: 3 },
]

const ZH_MONTH_MAP = {
  正: 1, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 冬: 11, 十二: 12, 腊: 12,
}

let lunarFormatter = null
try {
  lunarFormatter = new Intl.DateTimeFormat('en-u-ca-chinese', { month: 'numeric', day: 'numeric' })
} catch {
  lunarFormatter = null
}

function getLunarMonthDay(date) {
  if (!lunarFormatter) return null
  try {
    const parts = lunarFormatter.formatToParts(date)
    const monthPart = parts.find(p => p.type === 'month')?.value || ''
    const dayPart = parts.find(p => p.type === 'day')?.value || ''
    if (/bis|闰/i.test(monthPart)) return null
    let month = parseInt(monthPart.replace(/^M0*/i, ''), 10)
    if (!Number.isFinite(month)) {
      month = ZH_MONTH_MAP[monthPart.replace(/月$/, '')] || NaN
    }
    const day = parseInt(dayPart, 10)
    if (!Number.isFinite(month) || !Number.isFinite(day)) return null
    return { month, day }
  } catch {
    return null
  }
}

function isWithinFestival(fest, now = new Date()) {
  const year = now.getFullYear()
  const monthIdx = now.getMonth()
  const dayOfMonth = now.getDate()
  for (let offset = -fest.daysAfter; offset <= fest.daysBefore; offset++) {
    const probe = new Date(year, monthIdx, dayOfMonth + offset)
    if (fest.calendar === 'solar') {
      if (probe.getMonth() + 1 === fest.month && probe.getDate() === fest.day) return true
    } else if (fest.calendar === 'lunar') {
      const md = getLunarMonthDay(probe)
      if (md && md.month === fest.month && md.day === fest.day) return true
    }
  }
  return false
}

function getActiveFestivals(now = new Date()) {
  return FESTIVALS.filter(f => isWithinFestival(f, now))
}

function getTodayDateKey(now = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
}

module.exports = {
  FESTIVALS,
  getActiveFestivals,
  getTodayDateKey,
}
