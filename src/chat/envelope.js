// 消息信封：把「对方说的正文」和「系统给模型的说明」分隔开。
// 只在模型看到的文本里使用，不会出现在聊天界面上。
// 记号特意选得不容易被用户自然说出来，避免用户正文里碰巧出现同样的话造成歧义。
export const BODY_HEAD = '!$@#正文内容是#@$!'
export const BODY_TAIL = '!$@#正文结束#@$!'
export const NOTICE_HEAD = '!$@#系统提醒（不是对方说的话）#@$!'
export const NOTICE_TAIL = '!$@#系统提醒结束#@$!'

const MARKER_LINE = /^.*(?:!\$@#正文内容是#@\$!|!\$@#正文结束#@\$!|!\$@#系统提醒（不是对方说的话）#@\$!|!\$@#系统提醒结束#@\$!).*$(\r?\n)?/gm

// 记号形态：!$@#<内容>#@$!。payload 里若出现同款记号（手打或粘贴），会在信封内提前闭合正文，
// 让后半段读起来像「信封外的系统文本」= 注入面。包裹前先把 payload 里的完整记号中和掉；
// 包裹记号是 sanitize 之后才拼上去的，不受影响。[^#\n] 避免跨行误伤，60 字上限防灾难回溯。
const PAYLOAD_MARKER_RE = /!\$@#[^#\n]{0,60}#@\$!/g
const NEUTRALIZED_MARKER = '〔信封记号已过滤〕'

function sanitizePayload(text) {
  return String(text || '').replace(PAYLOAD_MARKER_RE, NEUTRALIZED_MARKER)
}

export function wrapBody(text) {
  const s = sanitizePayload(text)
  if (!s.trim()) return s
  return `${BODY_HEAD}\n${s}\n${BODY_TAIL}`
}

export function wrapNotice(text) {
  const s = sanitizePayload(text)
  if (!s.trim()) return s
  return `${NOTICE_HEAD}\n${s}\n${NOTICE_TAIL}`
}

// 把 content 数组里的文本块都包成「系统提醒」信封；图片等非文本块原样保留。
export function wrapNoticeContent(content) {
  return (content || []).map((c) => (c && c.type === 'text' && typeof c.text === 'string' ? { ...c, text: wrapNotice(c.text) } : c))
}

// 去掉所有信封记号行（只剥记号，不吞里面的话）。
export function stripEnvelope(text) {
  return String(text || '').replace(MARKER_LINE, '').replace(/\n{3,}/g, '\n\n').trim()
}

// 去掉整段系统提醒（模型如果把系统提醒照抄出来，就不要发进聊天）。
export function stripNoticeBlocks(text) {
  const re = /!\$@#系统提醒（不是对方说的话）#@\$![\s\S]*?!\$@#系统提醒结束#@\$!/g
  return String(text || '').replace(re, '').replace(/\n{3,}/g, '\n\n')
}

// 取出信封里的用户正文（连发合并会产生多个正文信封，全部取出）；没有正文信封就当普通文本处理（清掉系统提醒和记号）。
export function extractUserText(text) {
  const raw = String(text || '')
  const bodies = []
  const re = /!\$@#正文内容是#@\$!\s*\n?([\s\S]*?)\n?!\$@#正文结束#@\$!/g
  let m
  while ((m = re.exec(raw)) !== null) bodies.push(m[1].trim())
  if (bodies.length) return bodies.filter(Boolean).join('\n')
  return stripEnvelope(stripNoticeBlocks(raw)).trim()
}
