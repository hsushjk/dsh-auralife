// 消息信封与时间上下文清洗回归测试（用户反馈：通知/正常轮提示词与用户消息拼接，
// 模型复读 "Time sampled while preparing turn …" 而不给正经内容）。
// 跑法：在仓库根执行 npm test（即 node --test）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { wrapBody, wrapNotice, wrapNoticeContent, wrapToolReceipt, stripEnvelope, stripNoticeBlocks, extractUserText } from '../src/chat/envelope.js'
import { parseReply, stripHostReminders } from '../src/chat/reply.js'
import { defineTool } from '../src/tools/tools.js'
import { nowLine } from '../src/core/time.js'
import { stickerEmoji } from '../src/features/stickers.js'
import { rulesText } from '../src/persona/personas.js'

const body = '（'
const fullTimeLines = [
  'Time sampled while preparing turn 1, step 1: 2026-12-21T08:10:41+08:00[Asia/Hong_Kong]',
  'Browser time zone for this request: Asia/Hong_Kong. Interpret otherwise-unqualified dates and times in this zone.',
  'Elapsed since the preceding model-visible message: 10s.',
].join('\n')

test('信封：正文与系统提醒分隔，用户自带「正文内容是：」不受影响', () => {
  assert.equal(wrapBody(body), '!$@#正文内容是#@$!\n（\n!$@#正文结束#@$!')
  assert.equal(wrapNotice('系统说明'), '!$@#系统提醒（不是对方说的话）#@$!\n系统说明\n!$@#系统提醒结束#@$!')
  assert.equal(extractUserText(wrapNotice('提醒') + '\n' + wrapBody('你好')), '你好')
  assert.equal(extractUserText(wrapBody('第一句') + '\n' + wrapBody('第二句')), '第一句\n第二句')
  assert.equal(extractUserText(wrapBody('正文内容是：我自己说的')), '正文内容是：我自己说的')
  assert.deepEqual(wrapNoticeContent([{ type: 'text', text: '说明' }, { type: 'image', url: 'x' }]), [
    { type: 'text', text: wrapNotice('说明') },
    { type: 'image', url: 'x' },
  ])
  assert.equal(wrapToolReceipt('发出去了'), '!$@#工具回执（不是对方说的话）#@$!\n发出去了\n!$@#工具回执结束#@$!')
  assert.equal(extractUserText(wrapToolReceipt('发出去了') + '\n' + wrapBody('我在')), '我在')
  assert.equal(stripNoticeBlocks('前' + wrapToolReceipt('发出去了') + '后'), '前后')
  assert.equal(stripHostReminders('你这句「发出去了」是啥？\n' + wrapToolReceipt('发出去了')), '你这句「发出去了」是啥？')
  assert.equal(parseReply(wrapToolReceipt('发出去了')).silent, true)
  const tool = defineTool({ name: 'demo_send', execute: async () => ({ ok: true, message: '发出去了' }) })
  assert.deepEqual(tool.output.render({}, { ok: true, message: '发出去了' }), [{ type: 'text', text: wrapToolReceipt('发出去了') }])
})

test('剥离：只剥记号不吞内容，整段去系统提醒', () => {
  assert.equal(stripEnvelope(wrapBody('说的')), '说的')
  assert.equal(stripNoticeBlocks('前' + wrapNotice('系统说明') + '后'), '前后')
})

test('回复侧清洗：时间三行 / 身体状态 / 信封记号 / 协议残片', () => {
  assert.equal(stripHostReminders(fullTimeLines), '')
  assert.equal(stripHostReminders('好的\n' + fullTimeLines + '\n我在'), '好的\n\n我在')
  assert.equal(stripHostReminders('前\n!$@#正文内容是#@$!\n后'), '前\n后')
  assert.equal(stripHostReminders('正经回答\n' + wrapNotice('系统说明')), '正经回答')
  assert.equal(stripHostReminders('【你此刻的身体状态（每轮刷新，不是对方说的，也别说出来）】\n[身体状态] 你此刻神经紧绷\n[昨夜] 你记得自己做过一个梦\n嗯'), '嗯')
  assert.equal(stripHostReminders('hi~ 在呢</arg_value>'), 'hi~ 在呢')
  assert.equal(stripHostReminders('在呢<｜DSML｜arg_key name="x">y</arg_value>哦'), '在呢y哦')
  assert.deepEqual(parseReply('hi~ 在呢</arg_value>').items.filter((i) => i.kind === 'text').map((i) => i.value), ['hi~ 在呢'])
  assert.equal(parseReply(fullTimeLines).silent, true)
  assert.deepEqual(parseReply(wrapNotice('系统说明') + '\n' + wrapBody('我在')).items.filter((i) => i.kind === 'text').map((i) => i.value), ['我在'])
})

test('时间行 / 表情兜底 / 规则分工', () => {
  assert.equal(nowLine(new Date('2026-12-21T08:10:41+08:00')), '现在是 2026年12月21日 周一 08:10:41。')
  assert.equal(stickerEmoji('疑惑'), '❓')
  assert.equal(stickerEmoji('开心'), '😄')
  assert.equal(stickerEmoji('很开心'), '😄')
  assert.equal(stickerEmoji('某情绪'), '💬')
  const rules = rulesText('private', {})
  assert.match(rules, /正文内容是/)
  assert.match(rules, /系统提醒/)
  assert.doesNotMatch(rules, /正文内容是：/)
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  assert.match(readme, /!\$@#正文内容是#@\$!/)
})
