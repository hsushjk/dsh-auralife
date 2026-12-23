// core/announcement.js — 云公告：服务端统一拉取，三端（web/win/安卓）只展示。
// 公告源是仓库根的 announcement.json（GitHub raw 上的一个 JSON 文件）：
//   { "version": 1, "title": "…", "body": "…", "date": "2026-12-23" }
// version 是正整数：只有比本地记录的更大才算「又有新公告」。
// 弹窗去重用一份服务端标记（ackVersion，存数据目录 announcement.json）：
// 任何一端确认过，其它端就不再弹——三端不各自记状态，全部服务端管控。
// 默认经镜像站（ghp.kokona.org）访问 GitHub，镜像失败自动退直连；
// 开关关掉就完全不发任何请求（照顾不想要多余通信的用户）。
import { dataDir, readJson, writeJson, lockAndRun } from './store.js'

const DEFAULT_SOURCE = 'https://raw.githubusercontent.com/hsushjk/dsh-auralife/main/announcement.json'
const FETCH_TIMEOUT_MS = 15_000
const TITLE_MAX = 120
const BODY_MAX = 8000
const DATE_MAX = 20

const blankState = () => ({ version: 0, ackVersion: 0, announcement: null, fetchedAt: 0, error: '' })
const stateFile = () => dataDir('announcement.json')
const loadState = () => {
  const s = readJson(stateFile(), null)
  return { ...blankState(), ...((s && typeof s === 'object' && !Array.isArray(s)) ? s : {}) }
}

// 状态写全部进锁：DSH 多进程各自会拉公告/写 ack，读-改-写必须串行，
// 否则 A 进程的 ack 会被 B 进程拿着旧快照的落盘盖回去（弹窗就关不掉了）。
async function writeState(mutate) {
  return lockAndRun('announcement', () => {
    const st = loadState()
    const { next, extra } = mutate(st)
    if (next) saveState(next)
    return { next, extra }
  }, { staleMs: 5000, timeoutMs: 8000 })
}
function saveState(s) { writeJson(stateFile(), s) }

export function createAnnouncement({ getConfig, log, emit }) {
  let inFlight = null

  function cfg() {
    const a = getConfig().announcement || {}
    return {
      enabled: a.enabled !== false,
      mirror: String(a.mirror || '').trim(),
      source: String(a.source || '').trim() || DEFAULT_SOURCE,
    }
  }

  // 镜像站是 ghproxy 风格：把完整原始 URL 整个接在镜像域名后面。
  const joinMirror = (mirror, source) => mirror.replace(/\/+$/, '') + '/' + source.replace(/^\/+/, '')

  function parseAnnouncement(text) {
    const data = JSON.parse(text)
    const v = Math.floor(Number(data?.version))
    if (!Number.isFinite(v) || v <= 0) throw new Error('公告缺少有效的 version（正整数）')
    return {
      version: v,
      title: String(data.title || '公告').slice(0, TITLE_MAX),
      body: String(data.body || '').slice(0, BODY_MAX),
      date: String(data.date || '').slice(0, DATE_MAX),
    }
  }

  async function fetchOnce() {
    const c = cfg()
    const urls = []
    if (c.mirror) urls.push(joinMirror(c.mirror, c.source))
    urls.push(c.source) // 镜像失败退直连：同一份文件，两个地址总有一个能通
    let lastErr = ''
    for (const url of urls) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json' } })
        if (!res.ok) {
          // 先丢弃响应体再报错：没消费的 body 会让这条连接一直占着，直到 GC 回收。
          await res.body?.cancel().catch(() => {})
          throw new Error(`HTTP ${res.status}`)
        }
        const ann = parseAnnouncement(await res.text())
        const { extra } = await writeState((st) => {
          const changed = ann.version > (Number(st.version) || 0) // 比上次拉到的更大 = 又有新公告
          const next = {
            version: Math.max(Number(st.version) || 0, ann.version),
            ackVersion: Number(st.ackVersion) || 0,
            announcement: ann,
            fetchedAt: Date.now(),
            error: '',
          }
          return { next, extra: { changed } }
        })
        if (extra.changed) {
          log.info(`云公告：拉到 v${ann.version}「${ann.title}」（新）`)
          try { emit?.('announcement', { announcement: ann, fresh: ann.version > 0 }) } catch {}
        }
        return { ok: true, changed: extra.changed, announcement: ann }
      } catch (error) {
        lastErr = String(error?.message || error)
        log.warn(`云公告拉取失败（${url}）：${lastErr}`)
      }
    }
    await writeState((st) => ({ next: { ...st, fetchedAt: Date.now(), error: lastErr.slice(0, 200) }, extra: {} }))
    return { ok: false, error: lastErr }
  }

  // tick：拉一次。同进程并发去重（已在拉就复用同一个 promise）；多进程并发无害。
  // 带 maxAgeMs 时先看缓存：上次拉取成功且距现在不到 maxAgeMs，就不打上游——
  // 现在客户端一打开页面就会触发 GET，不节流的话每次刷新都要去打 GitHub。
  function tick({ maxAgeMs = 0 } = {}) {
    if (!cfg().enabled) return Promise.resolve({ ok: false, disabled: true })
    const st = loadState()
    if (maxAgeMs > 0 && !st.error && Number(st.fetchedAt) > 0 && Date.now() - Number(st.fetchedAt) < maxAgeMs) {
      return Promise.resolve({ ok: true, changed: false, cached: true })
    }
    if (inFlight) return inFlight
    inFlight = fetchOnce().finally(() => { inFlight = null })
    return inFlight
  }

  // get：给三端的当前状态。fresh = 有还没被任何一端确认的新公告。
  function get() {
    const c = cfg()
    const st = loadState()
    const ann = c.enabled ? (st.announcement || null) : null
    return {
      ok: true,
      enabled: c.enabled,
      announcement: ann,
      fresh: Boolean(ann && Number(ann.version) > (Number(st.ackVersion) || 0)),
      fetchedAt: Number(st.fetchedAt) || 0,
      error: c.enabled ? (st.error || '') : '',
    }
  }

  // ack：确认「当前公告」。不带版本参数——端上乱传版本号可能把没看过的旧公告标成已读。
  function ack() {
    return writeState((st) => {
      const v = Number(st.announcement?.version) || 0
      if (v > 0 && v > (Number(st.ackVersion) || 0)) return { next: { ...st, ackVersion: v }, extra: {} }
      return { next: null, extra: {} }
    }).then(() => get())
  }

  return { tick, get, ack }
}
