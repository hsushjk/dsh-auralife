// memory/replay.js — 重放（「梦境」环节）。
//
// 每天一次，调度在 v2.js 的 tick。做的事：
//   1. 建联想边（evidence：fact←episode；assoc：同主体 fact←fact，相似度做权重）；
//   2. 遗忘：间隔重复 recallability 掉到阈值以下且非硬档 → 记墓碑失效；
//      随后冷箱收纳退场的记忆（过保留期的旧事/梦、被取代与忘透的旧事实 → mem/cold/）；
//   3. 提炼 self：从「她做过/答应过/被推测」的事实提炼自我认知（life/self.js）。
import { recallability } from './recall.js'
import { similarity } from './similar.js'
import { createAssess } from './assess.js'
import { numOr, lockAndRun } from '../core/store.js'

// 遗忘阈值：recallability 低于此值且非硬档 → 忘掉。
// recallability = exp(-days / tau)，tau = 20×strength×(0.5+conf)。
// conf=0.4、从未被回忆的事实约 60 天后跌到 0.05；conf=0.9 的硬档用烙印曲线（见下）。
export const FORGET_RECALLABILITY = 0.05

// 烙印：硬档不是「永不遗忘」，而是「极难磨灭」——
// tau 365 天、阈值 0.001 → 约 7 年才磨灭；仍可被 supersede 立刻推翻（版本链照常）。
export const BRAND_TAU_DAYS = 365
export const BRAND_FORGET_RECALLABILITY = 0.001

export function createReplay({ store, life, self, dsh, getConfig, log = console }) {
  const assess = createAssess({ dsh, getConfig, store, log })
  // 1) 建联想边（幂等：已存在的 (a,b,kind) 不重复写）
  function buildEdges(now = Date.now()) {
    const fs = store.currentFacts()
    const eps = store.episodes()
    const existing = new Set(store.edges().map((e) => `${e.a}|${e.b}|${e.kind}`))
    const added = []
    const push = (a, b, kind, w, why) => {
      if (!a || !b || a === b) return
      const key = `${a}|${b}|${kind}`
      if (existing.has(key)) return
      existing.add(key)
      added.push(store.addEdge({ a, b, kind, w, why, at: now }))
    }

    // evidence：fact.ev 指向的 episode 与 fact 之间
    const epById = new Map(eps.map((e) => [e.id, e]))
    for (const f of fs) {
      for (const eid of f.ev || []) if (epById.has(eid)) push(f.id, eid, 'evidence', 1, 'episode')
    }

    // assoc：同主体（subj 或 aboutName）两两，Jaccard 相似度做权重（>0.15 才连）；
    // 没有主体的（客人随口一句/自述）按 chatId 分组，否则连建边资格都没有。
    const bySubj = new Map()
    for (const f of fs) {
      const explicit = (f.subj || f.aboutName || '').trim()
      const k = explicit || (f.chatId ? `chat:${f.chatId}` : '')
      if (!k) continue
      if (!bySubj.has(k)) bySubj.set(k, [])
      bySubj.get(k).push(f)
    }
    for (const [, group] of bySubj) {
      if (group.length < 2 || group.length > 40) continue
      for (let i = 0; i < group.length; i++)
        for (let j = i + 1; j < group.length; j++) {
          const w = similarity(group[i].text, group[j].text)
          if (w > 0.15) push(group[i].id, group[j].id, 'assoc', Number(w.toFixed(3)), 'same-subject')
        }
    }

    // relink：事实 supersede 后旧 id 变成死行，旧边还连着死行 → 新版本一条边都没有。
    // 把指向旧 id 的边迁到版本链头上，联想才不会跟着版本链一起断掉。
    const allFacts = store.facts()
    const byId = new Map(allFacts.map((f) => [f.id, f]))
    const supBy = new Map()
    for (const f of allFacts) if (f.supersedes) supBy.set(f.supersedes, f.id)
    const headId = (id) => {
      let cur = id
      const seen = new Set()
      while (supBy.has(cur) && !seen.has(cur)) { seen.add(cur); cur = supBy.get(cur) }
      return cur
    }
    for (const e of store.edges()) {
      const a = headId(e.a)
      const b = headId(e.b)
      if ((a !== e.a || b !== e.b) && byId.has(a) && byId.has(b)) push(a, b, e.kind, e.w, 'relink')
    }
    return added
  }

  // 2) 遗忘：非硬档按 recallability、硬档按烙印曲线（极难磨灭但可磨灭）
  async function forget(now = Date.now()) {
    const gone = []
    for (const f of store.currentFacts()) {
      if (f.archived) {
        const days = Math.max(0, (now - (f.t0 || now)) / 86400_000)
        const r = Math.exp(-days / BRAND_TAU_DAYS)
        if (r < BRAND_FORGET_RECALLABILITY && await store.forget(f.id, now)) {
          gone.push({ id: f.id, text: f.text, recallability: Number(r.toFixed(4)), brand: true })
          log.info(`烙印磨灭：「${f.text.slice(0, 40)}」(recallability=${r.toFixed(4)})`)
        }
        continue
      }
      const r = recallability(f, now)
      if (r < FORGET_RECALLABILITY && await store.forget(f.id, now)) {
        gone.push({ id: f.id, text: f.text, recallability: Number(r.toFixed(4)) })
        log.info(`遗忘：「${f.text.slice(0, 40)}」(recallability=${r.toFixed(4)})`)
      }
    }
    return gone
  }

  // 3) 提炼自我：只挑「她做过/答应过/被推测」且高可信的事实
  async function extractSelf(now = Date.now()) {
    const candidates = store.currentFacts().filter(
      (f) => (f.src === 'self_did' || f.src === 'inferred') && numOr(f.conf, 0) >= 0.5,
    )
    if (!candidates.length) return { extracted: null, merged: false, version: null }
    const extracted = await self.extract(candidates, { now })
    const merged = await self.merge(extracted, { now })
    return { extracted, merged: !!merged, version: merged ? merged.version : null }
  }

  // 主入口：重放一轮 = 建边 + 遗忘 + 认知审计 + 提炼 self + 读回自证。
  // 锁进公共入口：tick 与 debug 面板都能直接调 run，跨进程同一时刻只允许一个在重放。
  function run({ now = Date.now() } = {}) {
    return lockAndRun('memory-tick', async () => {
      const before = store.stats()
      const edges = buildEdges(now)
      const forgotten = await forget(now)
      // 冷箱：忘掉的、被取代的、过保留期的事件/梦，收进 mem/cold/（不在眼前，翻箱可查）
      const swept = await store.sweepCold({ now })
      const audited = await assess.auditFacts(now)
      const selfOut = await extractSelf(now)
      const after = store.stats()

      // 写完读回自证：边数增长、self 版本升级则认为本轮成功。
      const selfVersion = (life.load().self || {}).version ?? 0
      return {
        edgesAdded: edges.length,
        forgotten: forgotten.length,
        swept,
        audited: audited.audited,
        auditedOutdated: audited.outdated.length,
        selfVersion,
        // 冷箱会顺手清掉端点已退场的边，比较时把它们算回去，否则每晚清边都像「写边失败」
        receipt: { edgesWritten: after.edges >= before.edges + edges.length - (swept.edges || 0), selfMerged: selfOut.merged },
        stats: { before, after },
      }
    }, { staleMs: 300000 }) // 提炼 self 调 LLM，锁超龄放宽到 5 分钟
  }

  return { run, buildEdges, forget, extractSelf, assess }
}
