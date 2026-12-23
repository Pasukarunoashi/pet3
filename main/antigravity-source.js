'use strict'

// 判断 Antigravity 桌面版的 AI 是不是正在干活（只是开着窗口不算）。
// 它把每个对话存成一个 SQLite 数据库，边干边写。这里只读「最后一步的类型和状态」这两个数字，不读对话内容。

const fs = require('fs')
const os = require('os')
const path = require('path')
const { findPidsByName } = require('./win-process')

const DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity')
const CONVERSATIONS_DIR = path.join(DATA_DIR, 'conversations')

const STEP_MODEL_REPLY = 15 // 模型回复；其余类型是用户消息、工具调用等
const STATUS_DONE = 3
const STATUS_CANCELED = 6
const STATUS_ERROR = 7

// 一步没做完时最多等这么久没有新写入（长命令期间不会写），再久就当作崩溃留下的残局
const STEP_STALE_MS = 10 * 60 * 1000
// 工具跑完或用户刚发话、模型还没接上时，最多等这么久
const REPLY_STALE_MS = 2 * 60 * 1000

let readFailed = false

/** 最后一步是否说明「活还没干完」；idleMs 是距离数据库上次写入多久。 */
function isStepUnfinished({ type, status }, idleMs) {
  if (status === STATUS_CANCELED) return false
  if (type === STEP_MODEL_REPLY && (status === STATUS_DONE || status === STATUS_ERROR)) return false
  const settled = status === STATUS_DONE || status === STATUS_ERROR
  return idleMs < (settled ? REPLY_STALE_MS : STEP_STALE_MS)
}

function readLastStep(dbPath) {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare('SELECT step_type AS type, status FROM steps ORDER BY idx DESC LIMIT 1').get()
  } finally {
    db.close()
  }
}

function isAntigravityWorking(dir = CONVERSATIONS_DIR) {
  let names
  try {
    names = fs.readdirSync(dir)
  } catch {
    return false // 没装，或者还没用过
  }

  const now = Date.now()
  let appRunning = null
  for (const name of names) {
    // 对话打开着才有 -wal 文件；没有的不去碰，免得在它的目录里留下东西
    if (!name.endsWith('.db-wal')) continue
    const walPath = path.join(dir, name)
    try {
      const idleMs = now - fs.statSync(walPath).mtimeMs
      if (idleMs >= STEP_STALE_MS) continue
      appRunning ??= findPidsByName('Antigravity.exe')?.length !== 0
      if (!appRunning) return false
      const step = readLastStep(walPath.slice(0, -'-wal'.length))
      if (step && isStepUnfinished(step, idleMs)) return true
    } catch (err) {
      if (err.code === 'ENOENT') continue // 对话刚好被关掉
      if (!readFailed) console.warn('[pet3:antigravity] 读不到 Antigravity 的状态:', err.message)
      readFailed = true
    }
  }
  return false
}

module.exports = { isAntigravityWorking, isStepUnfinished, ANTIGRAVITY_DIR: DATA_DIR }
