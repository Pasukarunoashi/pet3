'use strict'

// 查找外部命令行工具：先看环境变量，再看默认安装位置，最后搜 PATH。
// 只认 .exe（execFile 不经过 shell，跑不了 .cmd）。都没找到时返回默认位置，界面照常显示「未找到」。

const fs = require('fs')
const os = require('os')
const path = require('path')

const HOME = os.homedir()
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local')

function isFile(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function findExe(exeName, envName, defaults) {
  const fromPath = String(process.env.PATH || '')
    .split(path.delimiter)
    .map(dir => dir.trim().replace(/^"|"$/g, ''))
    .filter(dir => path.isAbsolute(dir))
    .map(dir => path.join(dir, exeName))
  const candidates = [process.env[envName], ...defaults, ...fromPath].filter(p => p && path.isAbsolute(p))
  return candidates.find(isFile) || defaults[0]
}

const AGY_EXE = findExe('agy.exe', 'PET3_AGY_EXE', [path.join(LOCALAPPDATA, 'agy', 'bin', 'agy.exe')])
const CLAUDE_EXE = findExe('claude.exe', 'PET3_CLAUDE_EXE', [path.join(HOME, '.local', 'bin', 'claude.exe')])

// 给界面看的路径：把用户目录换成变量，录屏、截图时不会露出用户名
function displayPath(p) {
  const full = String(p || '')
  for (const [dir, label] of [[LOCALAPPDATA, '%LOCALAPPDATA%'], [HOME, '%USERPROFILE%']]) {
    if (full.toLowerCase().startsWith(dir.toLowerCase() + path.sep)) return label + full.slice(dir.length)
  }
  return full
}

module.exports = { AGY_EXE, CLAUDE_EXE, displayPath }
