// chat/turn-text.js — 按轮号暂存本轮最终文本、标记每轮是否已经结束过（防重复处理）。

const KEEP = 12
const KEEP_LEDGER = 24

export function initTurnText() {
  return new Map()
}

function keyOf(turn) {
  return turn === undefined || turn === null || turn === '' ? null : turn
}

export function rememberTurnText(map, turn, text) {
  const key = keyOf(turn)
  if (!(map instanceof Map) || !text || key === null) return
  map.set(key, text)
  // 只留最近 KEEP 轮：新轮插进来后清掉最老的别的轮（当前这轮永远保留）。
  if (map.size > KEEP) {
    for (const k of map.keys()) {
      if (k !== key) { map.delete(k); break }
    }
  }
}

// ---- 轮结束标记 ----
export function initTurnLedger() {
  return { settledTurns: new Set() }
}

function pruneSet(set) {
  if (!(set instanceof Set)) return
  if (set.size > KEEP_LEDGER) { for (const k of set) { set.delete(k); break } }
}

// 标记这一轮已经结束过；重复的 turn/end 直接忽略。
export function markSettledTurn(ledger, turn) {
  if (!ledger || typeof ledger !== 'object') return true
  const raw = turn === undefined || turn === null || turn === '' ? null : Number(turn)
  if (raw === null || !Number.isFinite(raw)) return true
  if (!(ledger.settledTurns instanceof Set)) ledger.settledTurns = new Set()
  if (ledger.settledTurns.has(raw)) return false
  ledger.settledTurns.add(raw)
  pruneSet(ledger.settledTurns)
  return true
}

export function takeTurnText(map, turn) {
  const key = keyOf(turn)
  if (!(map instanceof Map) || key === null) return ''
  const text = map.get(key) || ''
  map.delete(key)
  return text
}