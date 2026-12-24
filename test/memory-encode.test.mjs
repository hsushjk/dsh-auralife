// told 证据校验回归测试（用户反馈：日记会话把模型虚构的「主人喜欢下雪」当成 told 入库，
// 记忆面板显示「你说过」但用户从没说过）。校验器 vetTold 是纯函数，直接单测。
// 跑法：在仓库根执行 npm test（即 node --test）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { vetTold } from '../src/memory/encode.js'

// 合法 told：有对话原文、说话人在场、ev 与原话逐字（去标点空白）一致 → 保留
test('vetTold：合规 told 原样保留', () => {
  const f = { text: '小明喜欢雪', about_id: 'guest-1', src: 'told', ev: 'guest-1：我最喜欢下雪了！', conf: 0.6 }
  const demoted = vetTold([f], {
    people: ['guest-1'],
    userLines: ['guest-1（guest-1）：我最喜欢下雪了！', 'bot：那我们晚上去看彩灯好不好'],
  })
  assert.deepEqual(demoted, [])
  assert.equal(f.src, 'told')
  assert.equal(f.conf, 0.6)
})

// 日记/独白（无对话原文）：模型编的「主人亲口说过」必须整批降级 inferred
test('vetTold：日记等单方内容里没有对话原文，told 一律降级 inferred', () => {
  const f1 = { text: '主人喜欢下雪', about_id: 'owner', src: 'told', ev: '', conf: 0.7 }
  const f2 = { text: '主人平安夜摆苹果图彩头', src: 'told', ev: '主人说：摆个苹果平平安安', conf: 0.5 }
  const demoted = vetTold([f1, f2], { people: [], userLines: [] })
  assert.equal(demoted.length, 2)
  assert.ok(demoted.every((d) => /没有对话原文/.test(d.reason)))
  assert.equal(f1.src, 'inferred')
  assert.equal(f2.src, 'inferred')
  assert.ok(f1.conf <= 0.4 && f2.conf <= 0.4)
})

// 有对话但 ev 与原话对不上（模型改写/编造）：逐字比对失败即降级
test('vetTold：ev 与对话原文对不上 → 降级', () => {
  const f = { text: '主人讨厌下雨', about_id: 'owner', src: 'told', ev: 'owner：我讨厌下雨天', conf: 0.6 }
  const demoted = vetTold([f], {
    people: ['owner'],
    userLines: ['owner（owner）：今天雨好大，出门记得带伞', 'bot：好'],
  })
  assert.equal(demoted.length, 1)
  assert.match(demoted[0].reason, /逐字找不到/)
  assert.equal(f.src, 'inferred')
})

// ev 缺失：即便对话场景也不当 told
test('vetTold：ev 为空 → 降级', () => {
  const f = { text: '小明在备考', about_id: 'guest-2', src: 'told', ev: '   ', conf: 0.6 }
  const demoted = vetTold([f], { people: ['guest-2'], userLines: ['guest-2：我在备考'] })
  assert.equal(demoted.length, 1)
  assert.match(demoted[0].reason, /ev 为空/)
})

// 说话人不在场：about_id 不在本段 people 里 → 降级
test('vetTold：说话人不在本段对话 → 降级', () => {
  const f = { text: '小红喜欢猫', about_id: 'guest-3', src: 'told', ev: 'guest-3：我喜欢猫', conf: 0.6 }
  const demoted = vetTold([f], { people: ['guest-1'], userLines: ['guest-1：聊点别的吧'] })
  assert.equal(demoted.length, 1)
  assert.match(demoted[0].reason, /不在本段对话中/)
})

// 非 told 事实不受影响：日记里的 inferred 该保留保留
test('vetTold：inferred/self_did 不参与校验', () => {
  const fs = [
    { text: '主人好像喜欢下雪', about_id: 'owner', src: 'inferred', conf: 0.4 },
    { text: '答应陪主人看彩灯', src: 'self_did', conf: 0.6 },
  ]
  assert.deepEqual(vetTold(fs, { people: [], userLines: [] }), [])
  assert.equal(fs[0].src, 'inferred')
  assert.equal(fs[1].src, 'self_did')
})

// 引语容错：模型摘 ev 时可以带说话人前缀（姓名或 id），剥前缀后逐字命中即算数；
// 但前缀之外的正文必须逐字，多编一个字都算失败（最后一个用例）。
test('vetTold：ev 带姓名/前缀引语，剥前缀后逐字命中 → 保留', () => {
  const f = { text: '主人盼着下雪', about_id: 'owner', src: 'told', ev: '「主人：希望能下雪啊」', conf: 0.6 }
  const demoted = vetTold([f], { people: ['owner'], userLines: ['主人（owner）：希望能下雪啊！'] })
  assert.deepEqual(demoted, [])
})

// 前缀宽容不等于内容宽容：ev 里多出来的字（不在原话里）照样降级
test('vetTold：ev 夹带原文没有的内容 → 降级', () => {
  const f = { text: '主人盼着下雪', about_id: 'owner', src: 'told', ev: '「主人：希望能下雪啊」，她是这么想的', conf: 0.6 }
  const demoted = vetTold([f], { people: ['owner'], userLines: ['主人（owner）：希望能下雪啊！'] })
  assert.equal(demoted.length, 1)
  assert.match(demoted[0].reason, /逐字找不到/)
})
