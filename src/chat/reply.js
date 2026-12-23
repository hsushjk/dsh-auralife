// 回复解析：把模型输出拆成聊天消息项。模型回复协议：<voice>…</voice> 语音、<sticker:标签> 表情、<poke/> 拍一拍、
// <reply/> 引用对方刚发的那条、<reply:消息id> 引用指定消息（都挂到紧随其后的气泡上）、
// ![](url) 图片、<file:文件名>…</file> 发文件、||| 分隔多条气泡。
// 输出统一成 { kind: 'text'|'voice'|'sticker'|'image'|'file'|'poke', value, replyTo? }[]。
import { stripEnvelope, stripNoticeBlocks } from './envelope.js'

const SILENCE = '[沉默]'

// Markdown 粗浅去除：聊天里不该出现格式标记。
const MD_PATTERNS = [
  [/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, '$1'],
  [/`([^`\n]+)`/g, '$1'],
  [/\*\*([^*\n]+)\*\*/g, '$1'],
  [/__([^_\n]+)__/g, '$1'],
  [/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2'],
  [/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 $2'],
]
const MD_LINES = [
  [/^#{1,6}\s+/gm, ''],
  [/^\s*[-*+]\s+/gm, ''],
  [/^\s*>\s?/gm, ''],
  [/[ \t]+$/gm, ''],
]

export function stripMarkdown(text) {
  let out = String(text || '')
  for (const [re, rep] of MD_PATTERNS) out = out.replace(re, rep)
  for (const [re, rep] of MD_LINES) out = out.replace(re, rep)
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

// 宿主注入的 system-reminder 清理。
// DSH 的时间上下文等插件会往对话里注入 <system-reminder>…</system-reminder>（不同版本闭合标签
// 可能写成 </system-amber>）。模型偶尔会把这些宿主提示当正文照抄出来——那是给模型看的，不是聊天内容，
// 发出去就是把系统提示发进聊天。解析前整段剥掉，残留的单独标签和标志行也一并清掉。
const HOST_REMINDER_BLOCK = /<system-reminder>[\s\S]*?<\/system-(?:reminder|amber)>/gi
const HOST_REMINDER_TAG = /<\/?system-(?:reminder|amber)[^>]*>/gi
// DSH time-context 的读数固定三行，整块剥掉；单独漏了一两行也一起剥。
const HOST_REMINDER_TIME = /^.*Time sampled while preparing turn\b.*$(?:\r?\n)?/gim
const HOST_REMINDER_ZONE = /^.*Browser time zone for this request:.*$(?:\r?\n)?/gim
const HOST_REMINDER_ELAPSED = /^.*Elapsed since the preceding (?:model-visible message|step context):.*$(?:\r?\n)?/gim
const HOST_REMINDER_CONTENT = /^\s*Current content: \d+% \(\d+\/\d+\)\s*$/gim
const HOST_STATE_HEAD = /^【你此刻的身体状态[^\n]*】.*$(?:\r?\n)?/gim
const HOST_STATE_LINE = /^(?:\[身体状态\]|\[昨夜\]).*$(?:\r?\n)?/gim
// 旧版 time-context 可能出现在历史里且不带信封，从回复里漏出来时也剥掉。
// 运行时还会往模型输出里塞 af 元信息标签（<af tokens=… time=…>mNNNNN，可能不带闭合），
// 会连内容一起被原样发出去。解析前整段剥除，残缺的 af 标签残片也清掉。
const AF_META_TAG = /<af\b[^>]*>[\s\S]*?(?:<\/af\/?>|$)/gi
const AF_META_BROKEN = /<\/?af(?=[\s>]|$)[^<>]*$/gi
// GLM/Qwen 系列偶尔把工具调用协议的标签残片吐进正文（如 hi~ 在呢</arg_value>）。
// 只剥带尖括号的标签形态，不剥裸词——正常聊天里几乎不会写 <arg_value>，误伤极低。
// 词汇表来自 DSH workbuddy 适配器的 PROTOCOL_VOCABULARY / BLOCK_TAGS / 标记前缀。
const PROTOCOL_TAG = /<\/?(?:(?:｜DSML｜|\|\|DSML\|\||\|DSML\|)\s*)?(?:tool_calls|tool_call|tool-calls|tool-call|toolcalls|calls|invoke|parameter|arg_key|arg_value|arguments|think)\b[^>]*>/gi

export function stripHostReminders(text) {
  let out = String(text || '')
    .replace(HOST_REMINDER_BLOCK, '')
    .replace(HOST_REMINDER_TAG, '')
  out = stripNoticeBlocks(out)
  for (let i = 0; i < 3 && AF_META_TAG.test(out); i++) out = out.replace(AF_META_TAG, '')
  out = out.replace(AF_META_BROKEN, '')
  out = out.replace(PROTOCOL_TAG, '')
  out = stripNoticeBlocks(out)
  // 时间上下文三行：如果整段都在，一次清掉；否则逐行清。
  out = out
    .replace(/^Time sampled while preparing turn\b[\s\S]*?Elapsed since the preceding (?:model-visible message|step context):[^\n]*$/gim, '')
    .replace(HOST_REMINDER_TIME, '')
    .replace(HOST_REMINDER_ZONE, '')
    .replace(HOST_REMINDER_ELAPSED, '')
    .replace(HOST_REMINDER_CONTENT, '')
    .replace(HOST_STATE_HEAD, '')
    .replace(HOST_STATE_LINE, '')
  return stripEnvelope(out).replace(/\n{3,}/g, '\n\n')
}

// 沉默判定：识别几种「不接话」的写法。
const SILENCE_FORMS = new Set([SILENCE, '［沉默］', '(沉默)', '（沉默）'])
// isSilence 不能只做全等匹配：模型会重复输出（「[沉默][沉默]」）、追加解释（「[沉默]关于……」）、
// 或只用省略号表达不说话，这些整段会被当正文发进聊天。
// 判定标准：整段剥掉所有沉默记号后若什么都不剩，就是沉默。
const SILENCE_MARK_RE = /\[沉默\]|\[沉默\]|［沉默］|（沉默）|\(沉默\)|……+|⋯+|\.{3,}|。+/g

export function isSilence(text) {
  const t = String(text || '').trim()
  if (t === '') return true
  if (SILENCE_FORMS.has(t)) return true
  const stripped = t.replace(SILENCE_MARK_RE, '').trim()
  return stripped === ''
}

// 气泡上限：文字气泡最多 5 条，多的并进最后一条。
const MAX_BUBBLES = 5

function foldTextItems(items) {
  const textItems = items.filter((item) => item.kind === 'text')
  if (textItems.length <= MAX_BUBBLES) return items
  const firstKept = textItems.slice(0, MAX_BUBBLES - 1)
  const keep = new Set(firstKept)
  const folded = textItems.slice(MAX_BUBBLES - 1)
  const mergedValue = folded.map((item) => item.value).join('\n')
  // 被合并项里只有第一条 <reply> 生效（parseReply 已去重），合并时保留它，别让引用静默丢失。
  const replyTo = folded.map((item) => item.replyTo).find(Boolean)
  const merged = { kind: 'text', value: mergedValue, ...(replyTo ? { replyTo } : {}) }
  const result = []
  let mergedPlaced = false
  for (const item of items) {
    if (item.kind !== 'text' || keep.has(item)) result.push(item)
    else if (!mergedPlaced) {
      result.push(merged)
      mergedPlaced = true
    }
  }
  return result
}

// 回复内嵌标记扫描：一次正则找出下一个标记，按标记类型产出消息项。
const MARKER_RE = /<poke\s*\/?>|<reply(?::\s*([A-Za-z0-9_-]+))?\s*\/?>|<voice>([\s\S]*?)<\/voice>|<sticker:([^>]+?)>(?:\s*<\/sticker>)?|<file:([^>]+?)>([\s\S]*?)<\/file>|!\[[^\]]*\]\(\s*([^)\s]+)\s*\)/g

// 纯文本段落（可能是好几行），拆成可独立发送的消息项，同时过滤「模型自我规划」碎语
const PLANNER_PREFIXES = /^(回复|答|接着回|然后(再)?加|不过要注意|这里第)/
const PLANNER_SOUNDS = /听不清具体内容|自然地接话即可|没转成文字，只听到声音/

function lineWorthKeeping(line) {
  const t = String(line || '').trim()
  if (!t || isSilence(t)) return false
  if (/[：:]$/.test(t) && t.length <= 80) return false // 「回复：」「我觉得可以用语音：」
  if (PLANNER_PREFIXES.test(t) && t.length <= 60) return false
  if (/^[\[【（(][^\]】）)]{0,80}[\]】）)]$/.test(t)) return false // 「（先想一下）」
  if (PLANNER_SOUNDS.test(t)) return false
  return true
}

// 残留的协议标签（未配对成功时）不该出现在聊天正文里。
const STRAY_TAG_RE = /<reply[^>]*>|<voice>|<\/voice>|<file:[^<>]*>|<\/file>|<sticker:[^<>]*>|<\/sticker>|<poke\s*\/?>/gi

function stripStrayTags(text) {
  return String(text || '').replace(STRAY_TAG_RE, '')
}

// 未闭合标记：模型有时忘记写结束标签（`<voice>我就是想你了`、`<file:a.txt>hello`）。
// 从左到右找「开了没关」的那个标签，把它到行尾的内容当成完整的项。
const UNCLOSED_VOICE_RE = /<voice>((?:(?!<\/voice>)[\s\S])*)$/i
const UNCLOSED_FILE_RE = /<file:([^<>]+?)>((?:(?!<\/file>)[\s\S])*)$/i

function takeUnclosed(text) {
  const voice = UNCLOSED_VOICE_RE.exec(text)
  const file = UNCLOSED_FILE_RE.exec(text)
  const candidates = []
  if (voice) candidates.push({ index: voice.index, kind: 'voice', value: voice[1] })
  if (file) candidates.push({ index: file.index, kind: 'file', name: file[1].trim(), value: file[2] })
  if (!candidates.length) return null
  candidates.sort((a, b) => a.index - b.index)
  const first = candidates[0]
  return { before: text.slice(0, first.index), item: first }
}

function textToItems(value) {
  const cleaned = stripMarkdown(stripStrayTags(String(value || '').replace(/<\/?reply[^>]*>/g, '')))
  if (!cleaned || isSilence(cleaned)) return []
  const lines = splitLines(cleaned)
  return lines
    // 行首的沉默占位剥掉（「[沉默]关于……」→「关于……」），剥完空了就丢行
    .map((line) => line.replace(/^(?:\[沉默\]|\[沉默\]|［沉默］|（沉默）|\(沉默\))\s*/i, '').trim())
    .filter((line) => line && !isSilence(line))
    .filter(lineWorthKeeping)
    .map((line) => ({ kind: 'text', value: line }))
}

export function parseReply(text) {
  const raw = stripHostReminders(String(text || '')).trim()
  if (isSilence(raw)) return { silent: true, items: [] }

  const items = []
  let pendingReplyId = ''
  const attachPending = (insertedAt) => {
    if (pendingReplyId && items.length > insertedAt) {
      items[insertedAt].replyTo = pendingReplyId
      pendingReplyId = ''
    }
  }

  const handleBubble = (bubble) => {
    const segment = bubble.trim()
    if (!segment) return
    // 纯分隔符残渣（连打 ||| 被切剩的竖线）不当正文发出去
    if (/^[|｜\s]+$/.test(segment)) return
    let consumed = 0
    let match
    while ((match = MARKER_RE.exec(segment)) !== null) {
      const before = segment.slice(consumed, match.index)
      const at = items.length
      items.push(...textToItems(before))
      attachPending(at)
      const mid = items.length
      const marker = match[0]
      if (marker.startsWith('<poke')) {
        if (!items.some((item) => item.kind === 'poke')) items.push({ kind: 'poke', value: '' })
      } else if (marker.startsWith('<reply')) {
        // <reply/> 让 hub 去解析“对方刚发的那条”；<reply:id> 用消息 id（支持前 8 位缩写）
        pendingReplyId = match[1] || 'auto'
      } else if (match[2] !== undefined) {
        const spoken = stripMarkdown(match[2])
        if (spoken) items.push({ kind: 'voice', value: spoken })
      } else if (match[3] !== undefined) {
        const tag = match[3].trim()
        if (tag) items.push({ kind: 'sticker', value: tag })
      } else if (match[4] !== undefined) {
        const content = stripMarkdown(match[5]).trim()
        if (content) items.push({ kind: 'file', value: content, name: match[4].trim() })
      } else if (match[6] !== undefined) {
        items.push({ kind: 'image', value: match[6] })
      }
      attachPending(mid)
      consumed = MARKER_RE.lastIndex
    }
    const tail = items.length
    const tailText = segment.slice(consumed)
    const unclosed = takeUnclosed(tailText)
    if (unclosed) {
      items.push(...textToItems(unclosed.before))
      const content = stripMarkdown(stripStrayTags(unclosed.item.value)).trim()
      if (unclosed.item.kind === 'voice') {
        if (content) items.push({ kind: 'voice', value: content })
      } else if (content) {
        items.push({ kind: 'file', value: content, name: unclosed.item.name })
      }
    } else {
      items.push(...textToItems(tailText))
    }
    attachPending(tail)
  }

  for (const bubble of raw.split('|||')) handleBubble(bubble)

  // 只有第一条 <reply…> 生效，多出来的删掉
  let used = false
  for (const item of items) {
    if (!item.replyTo) continue
    if (used) delete item.replyTo
    used = true
  }

  // 兜底滤掉只剩省略号/沉默记号的文字气泡（如「……」「[沉默][沉默]」），防单行漏网。
  const kept = items.filter((item) => item.kind !== 'text' || !isSilence(item.value))
  if (!kept.length) return { silent: true, items: [] }
  return { silent: false, items: foldTextItems(kept) }
}

// 拆分文字：有代码块或太长的不拆；列表味重的不拆。
function splitLines(text) {
  const t = String(text || '').trim()
  if (!t) return []
  if (t.includes('```') || t.length > 240) return [t]
  const lines = t.split(/\n+/).map((s) => s.trim()).filter(Boolean)
  if (lines.length <= 1) return lines
  const listLike = lines.filter((line) => /^(\d+[.、)]|[-*•·])/.test(line)).length
  if (listLike >= Math.ceil(lines.length / 2)) return [t]
  return lines
}

// 打字感延时：按字数估时长，带随机抖动。
export function bubbleDelay(next = '', rand = Math.random) {
  if (typeof next === 'function') {
    rand = next
    next = ''
  }
  const length = String(next || '').length
  const estimated = 350 + length * 110 // 大约每秒 9 个字
  // 抖动要作用在钳制后的值上，再钳一次，否则长文会突破 4500 上限
  return Math.round(Math.min(4500, Math.max(700, estimated * (0.8 + rand() * 0.5))))
}
