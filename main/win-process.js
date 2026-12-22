'use strict'

// 在进程内直接问 Windows「有没有叫某个名字的进程、它的命令行是什么」。
// 以前靠反复启动 tasklist.exe / powershell.exe 来查，每次都要新建一个进程；这里一次只要几毫秒。
// koffi 不可用时返回 null，由调用方退回旧办法。

const TH32CS_SNAPPROCESS = 0x2
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const PROCESS_COMMAND_LINE_INFORMATION = 60

// PROCESSENTRY32W（64 位）的字段偏移
const ENTRY_SIZE = 568
const OFFSET_PID = 8
const OFFSET_EXE = 44

let api = null
let loadFailed = false

function loadApi() {
  if (api || loadFailed) return api
  if (process.platform !== 'win32' || process.arch === 'ia32') {
    loadFailed = true
    return null
  }
  try {
    const koffi = require('koffi')
    const kernel32 = koffi.load('kernel32.dll')
    const ntdll = koffi.load('ntdll.dll')
    api = {
      CreateToolhelp32Snapshot: kernel32.func('intptr_t __stdcall CreateToolhelp32Snapshot(uint32_t flags, uint32_t pid)'),
      Process32FirstW: kernel32.func('bool __stdcall Process32FirstW(intptr_t snapshot, void *entry)'),
      Process32NextW: kernel32.func('bool __stdcall Process32NextW(intptr_t snapshot, void *entry)'),
      OpenProcess: kernel32.func('intptr_t __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)'),
      CloseHandle: kernel32.func('bool __stdcall CloseHandle(intptr_t handle)'),
      NtQueryInformationProcess: ntdll.func(
        'int32_t __stdcall NtQueryInformationProcess(intptr_t handle, int32_t infoClass, void *buffer, uint32_t length, void *returnLength)'
      ),
    }
  } catch (err) {
    loadFailed = true
    console.warn('[pet3:win-process] 无法直接查询进程，改用 tasklist:', err?.message)
  }
  return api
}

/** 返回所有名为 exeName 的进程 PID；查询不可用时返回 null。 */
function findPidsByName(exeName) {
  const lib = loadApi()
  if (!lib) return null

  const snapshot = lib.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
  if (Number(snapshot) === -1 || !snapshot) return null

  const want = String(exeName).toLowerCase()
  const nameBytes = (want.length + 1) * 2 // 连同结尾的 \0 一起比，避免只匹配到前缀
  const entry = Buffer.alloc(ENTRY_SIZE)
  entry.writeUInt32LE(ENTRY_SIZE, 0)

  const firstChar = want.charCodeAt(0)

  const pids = []
  try {
    let ok = lib.Process32FirstW(snapshot, entry)
    while (ok) {
      // 先只比首字母（|0x20 转小写），绝大多数进程到这里就排除了
      if ((entry[OFFSET_EXE] | 0x20) === firstChar) {
        const name = entry.toString('utf16le', OFFSET_EXE, OFFSET_EXE + nameBytes).toLowerCase()
        if (name === `${want}\0`) pids.push(entry.readUInt32LE(OFFSET_PID))
      }
      ok = lib.Process32NextW(snapshot, entry)
    }
  } finally {
    lib.CloseHandle(snapshot)
  }
  return pids
}

/** 返回某个进程的完整命令行；拿不到（已退出、无权限、不可用）时返回 null。 */
function getCommandLine(pid) {
  const lib = loadApi()
  if (!lib) return null

  const handle = lib.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, Number(pid))
  if (!handle) return null
  try {
    // 返回内容是 UNICODE_STRING 头（16 字节）后面紧跟字符串本体
    const buffer = Buffer.alloc(66 * 1024)
    const status = lib.NtQueryInformationProcess(handle, PROCESS_COMMAND_LINE_INFORMATION, buffer, buffer.length, null)
    if (status !== 0) return null
    return buffer.toString('utf16le', 16, 16 + buffer.readUInt16LE(0))
  } finally {
    lib.CloseHandle(handle)
  }
}

module.exports = { findPidsByName, getCommandLine }
