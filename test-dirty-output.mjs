// 脏输出事故（2026-11-27/11-28）回归测试：跑 `node test-dirty-output.mjs`
// 覆盖当时漏进聊天的每一种形态 + 不该误伤的正常消息。
import { parseReply, isSilence, stripHostReminders } from './src/chat/reply.js'

let pass = 0
let fail = 0
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) { pass++; console.log('  ok  ' + name) }
  else { fail++; console.log('  FAIL ' + name + '\n    expected: ' + JSON.stringify(expected) + '\n    actual:   ' + JSON.stringify(actual)) }
}
function silentCase(name, text) {
  const r = parseReply(text)
  check(name, r.silent, true)
}
function sentCase(name, text, values) {
  const r = parseReply(text)
  check(name, r.silent === false ? r.items.filter((i) => i.kind === 'text').map((i) => i.value) : ['<silent>'], values)
}

console.log('== isSilence 单元 ==')
for (const t of ['', '[沉默]', '［沉默］', '(沉默)', '（沉默）', '[沉默][沉默]', '[沉默] [沉默]', '……', '…… ……', '[沉默]……', '……。', '[沉默]\n[沉默]']) {
  check('isSilence(' + JSON.stringify(t) + ')', isSilence(t), true)
}
for (const t of ['嗯', '好', '行', '中午了。 吃饭别又靠拖。', '我在', '[沉默]关于 m00380，我还是没有回应。', '……那好吧', '头还疼不疼了']) {
  check('isSilence(' + JSON.stringify(t) + ') === false', isSilence(t), false)
}

console.log('== parseReply：当时漏出去的原文 ==')
silentCase('「[沉默][沉默]」', '[沉默][沉默]')
silentCase('「[沉默] + 换行 + [沉默]」', '[沉默]\n[沉默]')
silentCase('「……」', '……')
silentCase('「[沉默]……」', '[沉默]……')
silentCase('纯 af 标签', '<af tokens="3" type="text" time="2026-11-27 18:31:39">m00784')
silentCase('af 标签无闭合', '<af tokens="3" type="text" time="2026-11-27 18:31:39">')
silentCase('af 标签 + 正文全是省略号', '<af tokens="3">m00784</af>\n……')
sentCase('af 标签包着正文要保留', '<af tokens="3">m00784</af>头还疼不疼了', ['头还疼不疼了'])

console.log('== parseReply：带解释的半沉默（应只保留解释，不含占位）==')
sentCase('[沉默] + 解释', '[沉默]关于 m00380，我还是没有回应。', ['关于 m00380，我还是没有回应。'])

console.log('== parseReply：正常消息不受影响 ==')
sentCase('带空格分隔的两句（原版 splitLines 只按换行拆，保持原行为）', '中午了。 吃饭别又靠拖。', ['中午了。 吃饭别又靠拖。'])
sentCase('嗯', '嗯', ['嗯'])
sentCase('省略号开头的真话', '……那好吧', ['……那好吧'])

console.log('== stripHostReminders ==')
check('剥 system-reminder 块', stripHostReminders('前面<system-reminder>x\ny</system-reminder>后面'), '前面后面')
check('剥残缺 af', stripHostReminders('<af tokens="3" type="text" time="2026-11-27 18:31:39">m00784'), '')

console.log(fail === 0 ? '\n全部通过：' + pass + ' 项' : '\n失败 ' + fail + ' 项 / 共 ' + (pass + fail) + ' 项')
process.exit(fail === 0 ? 0 : 1)
