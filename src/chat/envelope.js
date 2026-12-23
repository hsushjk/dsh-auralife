// 消息信封：把「对方说的正文」和「系统给模型的说明」分隔开。
// 只在模型看到的文本里使用，不会出现在聊天界面上。
// 记号特意选得不容易被用户自然说出来，避免用户正文里碰巧出现同样的话造成歧义。
export const BODY_HEAD = '!$@#正文内容是#@$!'
export const BODY_TAIL = '!$@#正文结束#@$!'
export const NOTICE_HEAD = '!$@#系统提醒（不是对方说的话）#@$!'
export const NOTICE_TAIL = '!$@#系统提醒结束#@$!'
// 工具回执专用：宿主把工具结果作为 user 角色交给模型时，即使模型照抄回执，也能精确剥掉。
export const TOOL_HEAD = '!$@#工具回执（不是对方说的话）#@$!'
export const TOOL_TAIL = '!$@#工具回执结束#@$!'

const MARKER_LINE = /^.*(?:!\$@#正文内容是#@\$!|!\$@#正文结束#@\$!|!\$@#系统提醒（不是对方说的话）#@\$!|!\$@#系统提醒结束#@\$!|!\$@#工具回执（不是对方说的话）#@\$!|!\$@#工具回执结束#@\$!).*$(\r?\n)?/gm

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

// 工具回执信封：与系统提醒分开，reply 侧可以只剥工具回执而不误伤真正的系统提醒内容。
export function wrapToolReceipt(text) {
  const s = sanitizePayload(text)
  if (!s.trim()) return s
  return `${TOOL_HEAD}\n${s}\n${TOOL_TAIL}`
}

// 把 content 数组里的文本块都包成「系统提醒」信封；图片等非文本块原样保留。
export function wrapNoticeContent(content) {
  return (content || []).map((c) => (c && c.type === 'text' && typeof c.text === 'string' ? { ...c, text: wrapNotice(c.text) } : c))
}

// 去掉所有信封记号行（只剥记号，不吞里面的话）。
export function stripEnvelope(text) {
  return String(text || '').replace(MARKER_LINE, '').replace(/\n{3,}/g, '\n\n').trim()
}

// 去掉整段系统提醒/工具回执（模型如果把说明照抄出来，就不要发进聊天）。两种信封各自配对，避免交叉误吞。
export function stripNoticeBlocks(text) {
  const notice = /!\$@#系统提醒（不是对方说的话）#@\$![\s\S]*?!\$@#系统提醒结束#@\$!/g
  const tool = /!\$@#工具回执（不是对方说的话）#@\$![\s\S]*?!\$@#工具回执结束#@\$!/g
  // 信封只包了一头（模型照抄/截断）：至少把记号行清掉，别让乱码发进聊天。
  const stray = /^.*(?:!\$@#(?:正文内容是|正文结束|系统提醒（不是对方说的话）|系统提醒结束|工具回执（不是对方说的话）|工具回执结束)#@\$!).*$(\r?\n)?/gm
  return String(text || '').replace(notice, '').replace(tool, '').replace(stray, '').replace(/\n{3,}/g, '\n\n')
}

// 取出信封里的用户正文（连发合并会产生多个正文信封，全部取出）；没有正文信封就当普通文本处理（清掉系统提醒、工具回执和记号）。
export function extractUserText(text) {
  const raw = String(text || '')
  const bodies = []
  const re = /!\$@#正文内容是#@\$!\s*\n?([\s\S]*?)\n?!\$@#正文结束#@\$!/g
  let m
  while ((m = re.exec(raw)) !== null) bodies.push(m[1].trim())
  if (bodies.length) return bodies.filter(Boolean).join('\n')
  return stripEnvelope(stripNoticeBlocks(raw)).trim()
}
