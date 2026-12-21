// 数据目录与 JSON 持久化。所有可写数据都放在 DSH 的插件数据目录下：
//   <DSH_HOME>/plugins-data/auralife/…（可用 AURALIFE_DATA_DIR 覆盖，测试用）
import { readFileSync, writeFileSync, mkdirSync, unlinkSync, openSync, closeSync, existsSync, renameSync, copyFileSync, statSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'

const osHome = () => process.env.DSH_HOME || join(homedir(), '.dsh')

let cachedBase = null
function pluginDataBase() {
  if (cachedBase === null) {
    cachedBase = process.env.AURALIFE_DATA_DIR || join(osHome(), 'plugins-data', 'auralife')
  }
  return cachedBase
}

export function dataDir(...segments) {
  return join(pluginDataBase(), ...segments)
}

// 数字兜底：Number() 对缺字段/脏数据得 NaN，且 NaN 不是 nullish（?? 挡不住），
// 会一路污染排序与持久化；统一走本函数。
export function numOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

export function ensureDir(target) {
  mkdirSync(target, { recursive: true })
  return target
}

// 读取 JSON。文件不存在 → fallback（值或工厂函数）。
// 解析失败视为损坏：原件挪成 <file>.corrupt-<时间戳> 留证，避免坏数据被默认值写回覆盖。
export function readJson(file, fallback) {
  const resolveFallback = () => (typeof fallback === 'function' ? fallback() : fallback)
  let parsed
  try {
    let raw = readFileSync(file, 'utf8')
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1) // 去 BOM
    parsed = JSON.parse(raw)
    return parsed
  } catch (err) {
    const missing = err && (err.code === 'ENOENT' || err.code === 'EISDIR')
    if (!missing) {
      const snapshot = `${file}.corrupt-${Date.now()}`
      try {
        renameSync(file, snapshot)
      } catch {
        try { copyFileSync(file, snapshot) } catch { /* 备份失败则放弃 */ }
      }
      console.warn(`[auralife] readJson 发现损坏文件，已备份到 ${snapshot}`)
    }
    return resolveFallback()
  }
}

export function writeJson(file, value) {
  ensureDir(dirname(file))
  const staging = `${file}.staging-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(staging, JSON.stringify(value, null, 2), 'utf8')
  try {
    renameSync(staging, file) // 同目录 rename = 原子替换
  } catch (err) {
    try { unlinkSync(staging) } catch { /* 清理失败不影响主流程 */ }
    throw err
  }
}

export { existsSync }

// 跨进程互斥锁：DSH 为每个会话进程各加载一份插件，同一批数据文件会被多个进程同时「读-改-写」。
// 锁 = locks/<name>.lock.json 的原子创建（openSync 'wx'：文件已存在必失败，跨平台原子）。
// 持有者把 {pid, at, token} 写进锁文件；崩溃未释放的锁超过 staleMs 会被下一位抢占。
// 等锁用 await sleep 让出事件循环；同步自旋（Atomics.wait）会卡住整个 DSH 进程。
// fn 同步/异步均可：返回值原样返回，抛错原样抛出；心跳与锁文件都在 finally 里释放。
// 名字带 Run 是有意的：返回 Promise，调用方忘了 await 就拿不到锁保护且不报错。
const lockFileFor = (name) => dataDir('locks', `${name}.lock.json`)
// 等锁定时器不能 unref：调用方正在 await 这把锁，unref 会让事件循环在只剩等锁时空掉、进程提前退出。
const lockSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, Math.max(0, ms)) })
// 每个进程只在首次取锁时清扫一次残留锁（见 sweepStaleLocks）。
let locksSwept = false

// 抢一次锁：成功返回 fd；被别的进程持有返回 null（顺手清掉超过 staleMs 的僵尸锁）。
function tryAcquireFileLock(lockFile, staleMs) {
  try {
    return openSync(lockFile, 'wx')
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
    try {
      const owner = JSON.parse(readFileSync(lockFile, 'utf8'))
      const abandoned = !owner || Date.now() - (owner.at || 0) > staleMs
      if (abandoned) unlinkSync(lockFile)
    } catch {
      // 解析失败可能是持有者刚 openSync 完、内容还没写完（活跃锁，绝不能删）；
      // 只有文件存在超过 staleMs（mtime 说明没人刷新心跳）才当僵尸删掉。
      try {
        const st = statSync(lockFile)
        if (Date.now() - st.mtimeMs > staleMs) unlinkSync(lockFile)
      } catch { /* 文件已消失：别人刚好拿走/释放 */ }
    }
    return null
  }
}

// 启动清扫：崩溃残留的锁文件可能永远等不到下一次抢锁来清（如只跑过一次的调试入口），
// 这里扫一遍 locks/，只删确定过期的：心跳（owner.at）或 mtime 超过 staleMs；
// 活跃锁（0 字节/半截 JSON）mtime 是新的，不会被误删。
export function sweepStaleLocks(staleMs = 15000, now = Date.now()) {
  const dir = dataDir('locks')
  let names = []
  try { names = readdirSync(dir).filter((n) => n.endsWith('.lock.json')) } catch { return 0 }
  let removed = 0
  for (const name of names) {
    const file = join(dir, name)
    try {
      let abandoned = false
      try {
        const owner = JSON.parse(readFileSync(file, 'utf8'))
        abandoned = !owner || now - (Number(owner.at) || 0) > staleMs
      } catch {
        const st = statSync(file)
        abandoned = now - st.mtimeMs > staleMs
      }
      if (abandoned) { unlinkSync(file); removed++ }
    } catch { /* 恰好被别人释放/删除：跳过 */ }
  }
  return removed
}

export async function lockAndRun(name, fn, opts = {}) {
  const { staleMs = 15000, timeoutMs = 8000, spinMs = 15 } = opts
  // 首次取锁时顺手扫一遍残留锁（每个进程一次即可，失败不影响正常抢锁）。
  if (!locksSwept) {
    locksSwept = true
    try { sweepStaleLocks() } catch { /* 清理失败则退回抢锁时的 stale 清理 */ }
  }
  const lockFile = lockFileFor(name)
  const giveUpAt = Date.now() + timeoutMs
  const token = `${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  ensureDir(dirname(lockFile))
  let fd = null
  let waitMs = spinMs
  for (;;) {
    fd = tryAcquireFileLock(lockFile, staleMs)
    if (fd !== null) break
    const left = giveUpAt - Date.now()
    if (left <= 0) {
      throw new Error(`lockAndRun: 拿不到锁 ${name}（${Math.round(timeoutMs / 1000)} 秒超时，可能别的进程卡死）`)
    }
    await lockSleep(Math.min(waitMs, left))
    waitMs = Math.min(250, Math.round(waitMs * 1.8))
  }
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }), 'utf8')
  } finally {
    closeSync(fd)
  }
  // 心跳：长任务（数秒以上的 LLM 调用）定期刷新 at，防止锁被别的进程当死锁抢走。
  // 心跳写回前必须校验 token 仍是自己的：锁被抢占换主后，旧进程的心跳不得写回旧 token，
  // 否则新持有者释放时校验失败、锁文件残留，旧进程 finally 还会误删别人的锁。
  // release 同样校验持有者，已丢锁时什么都不做。
  let heart = null
  let lost = false
  if (staleMs > 2000) {
    heart = setInterval(() => {
      try {
        const owner = JSON.parse(readFileSync(lockFile, 'utf8'))
        if (!owner || owner.token !== token) {
          lost = true
          try { clearInterval(heart) } catch { /* 忽略 */ }
          return
        }
        writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), token }), 'utf8')
      } catch {
        lost = true
        try { clearInterval(heart) } catch { /* 忽略 */ }
      }
    }, Math.max(500, Math.floor(staleMs / 3)))
    try { heart.unref?.() } catch { /* 忽略 */ }
  }
  try {
    return await fn()
  } finally {
    if (heart) clearInterval(heart)
    if (!lost) {
      try {
        const owner = JSON.parse(readFileSync(lockFile, 'utf8'))
        if (owner && owner.token === token) unlinkSync(lockFile)
      } catch { /* 已释放 */ }
    }
  }
}
