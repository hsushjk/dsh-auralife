const toMinutes = (s) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''))
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

export function inRange(date, from, to) {
  const a = toMinutes(from)
  const b = toMinutes(to)
  if (a === null || b === null) return false
  const now = date.getHours() * 60 + date.getMinutes()
  return a > b ? now >= a || now < b : now >= a && now < b
}

// 给模型的时间感：一句自然的中文时间，放在背景上下文里（不占用户消息）。
export function nowLine(date = new Date()) {
  const parts = {}
  try {
    const fmt = new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    })
    for (const p of fmt.formatToParts(date)) parts[p.type] = p.value
  } catch {
    const d = date
    const pad = (n) => String(n).padStart(2, '0')
    return `现在是 ${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}。`
  }
  if (!parts.year) return ''
  return `现在是 ${parts.year}年${parts.month}月${parts.day}日 ${parts.weekday || ''} ${parts.hour}:${parts.minute}:${parts.second || '00'}。`
}
