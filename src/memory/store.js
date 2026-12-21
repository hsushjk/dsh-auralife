// memory/store.js — 记忆 v2 的落盘层。
//
// 原则：原文永不复制、记录永不改写、索引可重建。
// facts / episodes / edges 按月分片 append-only 写 JSONL，每条一行，写坏一行不影响其余行。
// 事实更新/纠错 = 追加新行 + supersedes 指向旧 id，旧行永不改；
// 当前事实 = 排除被任何 supersedes 指向的行。
//
// 体量：episode 200-400B/条、fact ~300B/条，一年 <5MB；
// 启动时全量载入内存，append 只碰当月分片。
import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir, ensureDir, numOr, lockAndRun, readJson, writeJson } from '../core/store.js'
import { inferKind } from './similar.js'

export const monthKey = (t = Date.now()) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

export function newId() {
  return randomUUID().slice(0, 8)
}

export function createMemStore({ log = console } = {}) {
  const root = () => dataDir('mem')
  const dirOf = (kind) => join(root(), kind)

  let cache = null // { facts, episodes, edges }

  function loadLines(dir) {
    const out = []
    let names = []
    try { names = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort() } catch { return out }
    for (const f of names) {
      let txt = ''
      try { txt = readFileSync(join(dir, f), 'utf8') } catch { continue }
      for (const line of txt.split('\n')) {
        const s = line.trim()
        if (!s) continue
        try { out.push(JSON.parse(s)) } catch { /* 跳过坏行 */ }
      }
    }
    return out
  }

  // 缓存戳：facts/episodes/edges 分片文件的「名字+大小+mtime」。
  // 跨进程往盘里追加时戳会变，本进程据此读到新数据——缓存失效不能只依赖本进程 append。
  function stampOf(kind) {
    const dir = dirOf(kind)
    let names = []
    try { names = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort() } catch { return '' }
    let out = ''
    for (const n of names) {
      try { const st = statSync(join(dir, n)); out += `${n}:${st.size}:${st.mtimeMs}|` } catch { /* 文件刚好被删就跳过 */ }
    }
    return out
  }

  // 命中计数单独存 fact-hits.json：分片只留事实本身，读的时候再合并回各条事实。
  const hitsFile = () => join(root(), 'fact-hits.json')
  const loadHits = () => {
    const h = readJson(hitsFile(), () => ({}))
    return h && typeof h === 'object' && !Array.isArray(h) ? h : {}
  }
  const hitsStamp = () => {
    try { const st = statSync(hitsFile()); return `${st.size}:${st.mtimeMs}` } catch { return '' }
  }

  function all() {
    const stamp = `${stampOf('facts')}#${stampOf('episodes')}#${stampOf('edges')}#${hitsStamp()}`
    if (cache && cache.stamp === stamp) return cache
    // 事实按 id 取最后一行（last-wins）：更新都以追加新行落盘，内容从不就地改写，
    // 最后一行就是最新状态。
    const factsById = new Map()
    for (const f of loadLines(dirOf('facts'))) factsById.set(f.id, f)
    const hits = loadHits()
    for (const [id, h] of Object.entries(hits)) {
      const f = factsById.get(id)
      if (!f) continue
      factsById.set(id, { ...f, hits: numOr(h.hits, 0), hitDays: numOr(h.hitDays, 0), lastHit: numOr(h.lastHit, 0) })
    }
    cache = {
      stamp,
      facts: [...factsById.values()],
      factsById,
      episodes: loadLines(dirOf('episodes')),
      edges: loadLines(dirOf('edges')),
    }
    return cache
  }

  const invalidate = () => { cache = null }

  function append(kind, obj) {
    ensureDir(dirOf(kind))
    appendFileSync(join(dirOf(kind), `${monthKey()}.jsonl`), JSON.stringify(obj) + '\n', 'utf8')
    invalidate()
    return obj
  }

  // ---- 事实 ----
  function addFact(f) {
    const fact = {
      id: f.id || newId(),
      t0: f.t0 ?? Date.now(),
      text: String(f.text || '').trim().slice(0, 200),
      subj: String(f.subj ?? f.about ?? ''),
      aboutName: String(f.aboutName || ''),
      src: f.src || 'inferred',
      conf: Math.max(0, Math.min(1, numOr(f.conf, 0.5))),
      ev: Array.isArray(f.ev) ? f.ev : [],
      supersedes: f.supersedes || null,
      archived: Boolean(f.archived),
      tags: Array.isArray(f.tags) ? f.tags.slice(0, 8) : [],
      chatId: String(f.chatId || ''),
      // 事实类型：状态型（bug 在不在/版本多少）会被现实事件推翻、必须能复审；
      // 偏好型更稳定、按硬档处理。kind 优先用抽取模型给的，没给才走正则兜底；
      // kindSrc 留痕便于以后纠正。
      kind: f.kind || inferKind(f.text, f.src),
      kindSrc: f.kindSrc || (f.kind ? 'llm' : 'heuristic'),
      ...(f.hits != null ? { hits: Number(f.hits) || 0, hitDays: Number(f.hitDays) || 0, lastHit: f.lastHit || 0 } : {}),
    }
    return append('facts', fact)
  }

  function facts() { return all().facts }

  // 被任何 `supersedes` 指向的 id = 已被取代（死行）
  function supersededIds() {
    const s = new Set()
    for (const f of facts()) if (f.supersedes) s.add(f.supersedes)
    return s
  }

  function isCurrent(f, dead = supersededIds()) {
    return !f.invalidAt && !dead.has(f.id)
  }

  // 当前（未失效且未被取代）的事实，按 t0 升序
  function currentFacts() {
    const dead = supersededIds()
    return facts().filter((f) => isCurrent(f, dead)).sort((a, b) => a.t0 - b.t0)
  }

  function findFact(id) {
    return all().factsById.get(String(id)) || null
  }

  // 沿 supersedes 链取未失效的「头」（最新版本）
  function headOf(id) {
    const byId = all().factsById
    let cur = byId.get(String(id))
    if (!cur) return null
    const seen = new Set()
    while (!seen.has(cur.id)) {
      seen.add(cur.id)
      const next = facts().filter((f) => f.supersedes === cur.id).sort((a, b) => b.t0 - a.t0)[0]
      if (!next) return cur
      cur = next
    }
    return cur
  }

  // 某人（subj）的当前事实
  function factsBySubj(subj) {
    const dead = supersededIds()
    return facts().filter((f) => f.subj === String(subj) && isCurrent(f, dead)).sort((a, b) => a.t0 - b.t0)
  }

  // 命中计数只更新 hits/hitDays/lastHit，不动 t0。
  // 多进程下 find→append 的读-改-写必须进锁；计数写 fact-hits.json，读时由 all() 合并。
  function bumpHit(id, now = Date.now()) {
    return lockAndRun('mem-facts', () => {
      // 锁内先丢进程缓存再读，确保拿到别的进程刚写入的事实与计数。
      invalidate()
      const f = findFact(id)
      if (!f) return false
      const hits = loadHits()
      const cur = hits[id] || {}
      const oldDays = numOr(cur.hitDays, numOr(f.hitDays, 0))
      const oldHit = numOr(cur.lastHit, numOr(f.lastHit, 0))
      const sameDay = oldHit && new Date(oldHit).toDateString() === new Date(now).toDateString()
      hits[id] = {
        hits: numOr(cur.hits, numOr(f.hits, 0)) + 1,
        hitDays: oldDays + (sameDay ? 0 : 1),
        lastHit: now,
      }
      writeJson(hitsFile(), hits)
      invalidate()
      return true
    }, { staleMs: 10000, timeoutMs: 5000 })
  }

  // 遗忘：append 一行 invalidAt 墓碑（旧行不改，last-wins 后 isCurrent 判失效）。
  // 由重放遗忘与认知审计调用；硬档走 replay 的烙印曲线，磨得更慢但也会磨灭。
  function forget(id, now = Date.now()) {
    return lockAndRun('mem-facts', () => {
      invalidate()
      const f = findFact(id)
      if (!f || f.invalidAt) return false
      append('facts', { ...f, invalidAt: now })
      return true
    }, { staleMs: 10000, timeoutMs: 5000 })
  }

  // 追加新事实并让 `supersedes` 指向旧 id（旧行不改，天然版本链）
  function supersede(oldId, patch) {
    return lockAndRun('mem-facts', () => {
      invalidate()
      const old = findFact(oldId)
      const fact = addFact({
        ...patch,
        supersedes: oldId,
        t0: patch.t0 ?? (old ? old.t0 : Date.now()), // t0 保持第一次发生的时间
        subj: patch.subj ?? old?.subj ?? '',
        aboutName: patch.aboutName ?? old?.aboutName ?? '',
      })
      return fact
    }, { staleMs: 10000, timeoutMs: 5000 })
  }

  // 把事实挂到 episode 上（证据链：这条记忆来自哪段经历）；幂等去重。
  function linkEvidence(factId, episodeId) {
    return lockAndRun('mem-facts', () => {
      invalidate()
      const f = findFact(factId)
      if (!f) return false
      const ev = Array.isArray(f.ev) ? f.ev : []
      if (ev.includes(episodeId)) return false
      append('facts', { ...f, ev: [...ev, episodeId] })
      return true
    }, { staleMs: 10000, timeoutMs: 5000 })
  }

  // 纠正事实类型：抽取时模型给了明确 kind、旧记忆却是正则兜底猜出来的，
  // 在同一 id 上追加一行修正记录（last-wins 留痕）。
  function setFactKind(id, kind) {
    return lockAndRun('mem-facts', () => {
      invalidate()
      const f = findFact(id)
      if (!f) return false
      const next = String(kind || '')
      if (!['state', 'preference', 'knowledge', 'memory'].includes(next)) return false
      // 同一类型也要留痕：模型确认过的 kind 值得标成 llm，否则会被当成「猜的」反复送去纠正。
      if (f.kind === next && f.kindSrc === 'llm') return false
      append('facts', { ...f, kind: next, kindSrc: 'llm' })
      return true
    }, { staleMs: 10000, timeoutMs: 5000 })
  }

  // 标记「这条事实最近被主动想起/说过」（防同一句反复被忽然想起）。
  function markSpoken(id, now = Date.now()) {
    return lockAndRun('mem-facts', () => {
      invalidate()
      const f = findFact(id)
      if (!f) return false
      append('facts', { ...f, lastSpokenAt: now })
      return true
    }, { staleMs: 10000, timeoutMs: 5000 })
  }

  // 标记「这条事实刚被审计过」（防状态型事实每天都被复审、天天烧模型）。
  function markAudited(id, now = Date.now()) {
    return lockAndRun('mem-facts', () => {
      invalidate()
      const f = findFact(id)
      if (!f) return false
      append('facts', { ...f, lastAuditAt: now })
      return true
    }, { staleMs: 10000, timeoutMs: 5000 })
  }

  // ---- 事件 ----
  function addEpisode(e) {
    const ep = {
      id: e.id || newId(),
      t0: e.t0 ?? Date.now(),
      t1: e.t1 ?? e.t0 ?? Date.now(),
      chatId: String(e.chatId || ''),
      people: Array.isArray(e.people) ? e.people : [],
      moodIn: e.moodIn ?? null,
      moodOut: e.moodOut ?? null,
      raw: e.raw || null, // 只存原文区间指针（{ fromId, toId }），不复制原文
      summary: String(e.summary || ''),
      tags: Array.isArray(e.tags) ? e.tags.slice(0, 8) : [],
      salience: Math.max(0, Math.min(1, numOr(e.salience, 0.5))),
      d: e.d ?? null, // 区分度（预留）
      S: e.S ?? null, // 记忆强度（预留）
      recallCount: Number(e.recallCount) || 0,
      lastRecall: e.lastRecall || 0,
      // 梦：不是事实，只落 episode；kind/title/mood/materials 支撑以后召回「我梦见过这件事」。
      kind: String(e.kind || 'event').slice(0, 20),
      title: String(e.title || '').slice(0, 40),
      mood: String(e.mood || '').slice(0, 20),
      materials: Array.isArray(e.materials) ? e.materials.filter((x) => typeof x === 'string' && x).slice(0, 8) : [],
      stage: String(e.stage || '').slice(0, 10),
    }
    return append('episodes', ep)
  }

  function episodes() { return all().episodes }

  // ---- 联想边（replay.js 建，这里提供写入口）----
  function addEdge(e) {
    const edge = {
      id: e.id || newId(),
      a: String(e.a || ''),
      b: String(e.b || ''),
      kind: e.kind || 'assoc', // evidence | assoc | dreamed
      w: Math.max(0, numOr(e.w, 1)),
      why: String(e.why || ''),
      at: e.at ?? Date.now(),
    }
    return append('edges', edge)
  }

  function edges() { return all().edges }

  function stats() {
    const dead = supersededIds()
    const fs = facts()
    const live = fs.filter((f) => isCurrent(f, dead))
    return {
      facts: fs.length,
      currentFacts: live.length,
      superseded: fs.length - live.length,
      archived: live.filter((f) => f.archived).length,
      episodes: episodes().length,
      edges: edges().length,
    }
  }

  // 按 chatId 清理一个会话的全部记忆（删客人时用）：重写分片，丢掉该会话的事实/事件
  // 及连着这些事实的联想边，返回各 kind 删掉的条数。
  // 整份重写分片必须和 append 共用 mem-facts 锁；写盘失败直接抛给调用方，
  // 静默吞掉会让删除看起来成功而记忆残留。
  function purgeChat(chatId) {
    const id = String(chatId || '')
    if (!id) return Promise.resolve({ facts: 0, episodes: 0, edges: 0 })
    return lockAndRun('mem-facts', () => {
    const removed = new Set()
    const filterKind = (kind, keepFn) => {
      const dir = dirOf(kind)
      let names = []
      try { names = readdirSync(dir).filter((f) => f.endsWith('.jsonl')) } catch { return 0 }
      let dropped = 0
      for (const name of names) {
        const p = join(dir, name)
        let txt = ''
        try { txt = readFileSync(p, 'utf8') } catch { continue }
        const keep = []
        for (const line of txt.split('\n')) {
          const s = line.trim()
          if (!s) continue
          let rec = null
          try { rec = JSON.parse(s) } catch { continue }
          if (keepFn(rec)) keep.push(s)
          else {
            dropped++
            if (kind === 'facts' && rec.id) removed.add(rec.id)
          }
        }
        // 整份重写用临时文件+改名：删客人/整理时断电不能把整月分片截断
        if (dropped) writeTextAtomic(p, keep.length ? keep.join('\n') + '\n' : '')
      }
      return dropped
    }
    const facts = filterKind('facts', (r) => r.chatId !== id && r.subj !== id)
    const eps = filterKind('episodes', (r) => r.chatId !== id)
    const edges = filterKind('edges', (r) => !removed.has(r.a) && !removed.has(r.b))
    // 被删掉的事实不该再在命中计数里留着一行
    if (removed.size) {
      const hits = loadHits()
      let touched = false
      for (const fid of removed) if (hits[fid]) { delete hits[fid]; touched = true }
      if (touched) writeJson(hitsFile(), hits)
    }
    invalidate()
    return { facts, episodes: eps, edges }
    }, { staleMs: 10000, timeoutMs: 15000 })
  }

  // 整份覆盖写：先写同目录临时文件并 fsync，再 rename 原子替换，
  // 断电/被杀不会把整月分片截成半份，结果要么是旧文件、要么是新文件。
  // 残留的 .staging-* 不是 .jsonl 后缀，加载时会被忽略。
  function writeTextAtomic(file, text) {
    const staging = `${file}.staging-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    const fd = openSync(staging, 'w')
    try {
      writeSync(fd, text)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    try {
      renameSync(staging, file) // 同目录 rename = 原子替换
    } catch (err) {
      try { unlinkSync(staging) } catch { /* 清理失败不影响主流程 */ }
      throw err
    }
  }

  // 一次性整理 facts 分片：同一 id 只保留最后一行，清掉重复行与坏行。
  // 只在启动时跑一次，且只在真发现重复/坏行时才重写（走 writeTextAtomic）。
  // addFact 的 append 不进这把锁，理论上与别的进程同毫秒追加可能丢一行，
  // 概率极低，用紧凑文件换掉堆积更划算。返回 {files,removed}。
  function compactFacts() {
    return lockAndRun('mem-facts', () => {
      invalidate()
      const dir = dirOf('facts')
      let names = []
      try { names = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort() } catch { return { files: 0, removed: 0 } }
      let files = 0
      let removed = 0
      for (const name of names) {
        const p = join(dir, name)
        let txt = ''
        try { txt = readFileSync(p, 'utf8') } catch { continue }
        const lines = txt.split('\n').map((l) => l.trim()).filter(Boolean)
        const parsed = lines.map((line) => { try { return JSON.parse(line) } catch { return null } })
        const last = new Map()
        parsed.forEach((rec, i) => { if (rec && rec.id != null) last.set(String(rec.id), i) })
        const keep = []
        for (let i = 0; i < parsed.length; i++) {
          const rec = parsed[i]
          if (!rec || rec.id == null) { removed++; continue }
          if (last.get(String(rec.id)) !== i) { removed++; continue }
          keep.push(lines[i])
        }
        if (keep.length !== lines.length) {
          writeTextAtomic(p, keep.length ? keep.join('\n') + '\n' : '')
          files++
        }
      }
      invalidate()
      return { files, removed }
    }, { staleMs: 10000, timeoutMs: 15000 })
  }

  // ---- 冷箱（mem/cold/）：退场的记忆收进箱子——不在眼前，但没撕掉，翻箱可查 ----
  // 像人的两条规律：
  //   事件与梦会自己退场：梦两周、日常旧事三个月、大事一年；被想起过就从最后一次想起重新算；
  //   已成为事实证据的经历不退场（它已经长成「我知道的事」）。
  //   事实只在心退出后进箱：被取代的旧版本立刻进箱（改口即替换），遗忘墓碑先留
  //   两个月的模糊痕迹（话到嘴边想不起来的那种），过了宽限期才整条进箱。
  // 冷箱按月分片存原行原文（mem/cold/facts-YYYY-MM.jsonl），想找回把行拼回分片即可；
  // 先写冷箱、再重写分片：中间断电最坏两处都在（last-wins 照常），不会丢。
  const EP_DREAM_KEEP_DAYS = 14
  const EP_EVENT_KEEP_DAYS = 90
  const EP_SALIENT_KEEP_DAYS = 365
  const EP_SALIENT = 0.8
  const FACT_TOMB_GRACE_DAYS = 60

  function sweepCold({ now = Date.now() } = {}) {
    return lockAndRun('mem-facts', () => {
      invalidate()
      const out = { facts: 0, episodes: 0, edges: 0, bytes: 0 }
      const dayMs = 86400_000
      // 分片 → [{ p, s, rec }]：文件序即追加序；坏行 rec=null，留原地给加载层/compactFacts 处理
      const readRows = (kind) => {
        const dir = dirOf(kind)
        let names = []
        try { names = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort() } catch { /* 目录还没建 */ }
        const rows = []
        for (const name of names) {
          const p = join(dir, name)
          let txt = ''
          try { txt = readFileSync(p, 'utf8') } catch { continue }
          for (const raw of txt.split('\n')) {
            const s = raw.trim()
            if (!s) continue
            let rec = null
            try { rec = JSON.parse(s) } catch { }
            rows.push({ p, s, rec })
          }
        }
        return rows
      }
      // 剔除 dropFn 命中的行并原子重写受影响分片，返回被移出的原行
      const rewriteShards = (rows, dropFn) => {
        const keepByShard = new Map()
        const origByShard = new Map()
        const moved = []
        for (const r of rows) {
          origByShard.set(r.p, (origByShard.get(r.p) || 0) + 1)
          if (dropFn(r)) { moved.push(r.s); continue }
          if (!keepByShard.has(r.p)) keepByShard.set(r.p, [])
          keepByShard.get(r.p).push(r.s)
        }
        for (const [p, orig] of origByShard) {
          const keep = keepByShard.get(p) || []
          if (keep.length !== orig) writeTextAtomic(p, keep.length ? keep.join('\n') + '\n' : '')
        }
        return moved
      }
      const coldWrite = (kind, lines) => {
        if (!lines.length) return
        ensureDir(join(root(), 'cold'))
        const text = lines.join('\n') + '\n'
        appendFileSync(join(root(), 'cold', `${kind}-${monthKey(now)}.jsonl`), text, 'utf8')
        out.bytes += text.length
      }

      // 1) facts：被取代的旧 id 立即进箱；遗忘墓碑过宽限期整条进箱；当前事实一行不动。
      const frows = readRows('facts')
      const lastById = new Map()
      for (const r of frows) if (r.rec?.id != null) lastById.set(String(r.rec.id), r.rec)
      const superseded = new Set()
      for (const r of frows) if (r.rec?.supersedes) superseded.add(String(r.rec.supersedes))
      const movedIds = new Set()
      for (const [id, last] of lastById) {
        if (superseded.has(id) || (last.invalidAt && now - last.invalidAt > FACT_TOMB_GRACE_DAYS * dayMs)) movedIds.add(id)
      }
      if (movedIds.size) {
        coldWrite('facts', rewriteShards(frows, (r) => r.rec?.id != null && movedIds.has(String(r.rec.id))))
        out.facts = movedIds.size
        const hits = loadHits()
        let touched = false
        for (const id of movedIds) if (hits[id]) { delete hits[id]; touched = true }
        if (touched) writeJson(hitsFile(), hits)
      }

      // 2) episodes：过保留期退场；当前事实的证据、最近被想起过的例外。
      const erows = readRows('episodes')
      if (erows.length) {
        const referenced = new Set()
        for (const f of currentFacts()) for (const eid of f.ev || []) referenced.add(String(eid))
        const keepDays = (e) =>
          e.kind === 'dream' ? EP_DREAM_KEEP_DAYS
            : numOr(e.salience, 0.5) >= EP_SALIENT ? EP_SALIENT_KEEP_DAYS
              : EP_EVENT_KEEP_DAYS
        let faded = 0
        const moved = rewriteShards(erows, (r) => {
          const e = r.rec
          if (!e?.id || referenced.has(String(e.id))) return false
          // 退场计时锚在「最后一次被想起」：常回忆的事不老
          const anchor = Math.max(numOr(e.t1, numOr(e.t0, 0)), numOr(e.lastRecall, 0))
          if (!anchor || now - anchor <= keepDays(e) * dayMs) return false
          faded++
          return true
        })
        coldWrite('episodes', moved)
        out.episodes = faded
      }

      // 3) edges：联想只连还记得的事——端点已退场的边顺手清掉（不进箱，索引可重建）。
      const alive = new Set()
      for (const [id] of lastById) if (!movedIds.has(id)) alive.add(id)
      for (const r of readRows('episodes')) if (r.rec?.id != null) alive.add(String(r.rec.id))
      const xrows = readRows('edges')
      if (xrows.length) {
        let pruned = 0
        rewriteShards(xrows, (r) => {
          const e = r.rec
          const dead = !e || !alive.has(String(e.a)) || !alive.has(String(e.b))
          if (dead) pruned++
          return dead
        })
        out.edges = pruned
      }

      invalidate()
      return out
    }, { staleMs: 10000, timeoutMs: 15000 })
  }

  // 破坏性清空（仅 debug 用，见 web/routes/debug.js）：删掉该 kind 的全部 jsonl。
  function clear(kind) {
    const dir = dirOf(kind)
    let n = 0
    try {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.jsonl')) continue
        unlinkSync(join(dir, f))
        n++
      }
    } catch { /* 目录不存在 = 已空 */ }
    invalidate()
    return n
  }

  // 冷箱盘点：mem/cold/ 各分片的行数与字节数（衰减可视化用），没有冷箱就报零
  function coldStats() {
    const dir = join(root(), 'cold')
    let names = []
    try { names = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort() } catch { /* 还没有冷箱 */ }
    const shards = []
    let rows = 0
    let bytes = 0
    for (const name of names) {
      let txt = ''
      try { txt = readFileSync(join(dir, name), 'utf8') } catch { continue }
      const n = txt.split('\n').filter((l) => l.trim()).length
      const size = Buffer.byteLength(txt)
      rows += n
      bytes += size
      shards.push({ file: name, rows: n, bytes: size })
    }
    return { shards, rows, bytes }
  }

  // 保留期常量随数据一起暴露：衰减可视化和冷箱清理必须看同一份规则，不许各记各的
  const coldPolicy = () => ({
    dreamDays: EP_DREAM_KEEP_DAYS,
    eventDays: EP_EVENT_KEEP_DAYS,
    salientDays: EP_SALIENT_KEEP_DAYS,
    salient: EP_SALIENT,
    tombGraceDays: FACT_TOMB_GRACE_DAYS,
  })

  return {
    addFact, addEpisode, addEdge,
    facts, episodes, edges,
    currentFacts, findFact, headOf, factsBySubj,
    bumpHit, supersede, forget, linkEvidence,
    markSpoken, markAudited, setFactKind,
    stats, newId, monthKey, clear, purgeChat, compactFacts, sweepCold,
    coldStats, coldPolicy,
  }
}
