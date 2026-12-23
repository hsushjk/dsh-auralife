// 云公告（src/core/announcement.js）单元测试。
// 不起 DSH：数据目录指到临时目录，公告源和镜像都用本地 http 服务模拟，全程不碰外网。
// 跑法：在仓库根执行 npm test（即 node --test）。
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// store.js 在第一次用到数据目录时才读 AURALIFE_DATA_DIR 并缓存，
// 所以必须「先设环境变量、再导入被测模块」；顺序反了，状态会写进真实数据目录。
const tmp = mkdtempSync(join(tmpdir(), 'auralife-announcement-'))
process.env.AURALIFE_DATA_DIR = tmp
const { dataDir } = await import('../src/core/store.js')
const { createAnnouncement } = await import('../src/core/announcement.js')

// 隔离自检：数据目录没被重定向就整份失败——宁可测试不跑，也不能碰用户数据。
assert.ok(dataDir().startsWith(tmp), `数据目录没有被重定向到临时目录：${dataDir()}`)

const stateFile = join(tmp, 'announcement.json')
const readState = () => JSON.parse(readFileSync(stateFile, 'utf8'))

// 公告源：/announcement.json 是直连地址；/mirror/… 模拟 ghproxy 式镜像（完整源地址接在后面）。
// 下面几个旋钮由用例拨动，分别模拟「源站出错 / 镜像出错 / 连接被掐断 / 返回非 JSON」。
let payload = null
let rawBody = null
let failDirect = 0
let failMirror = 0
let killDirect = false
let hits = []

const server = createServer((req, res) => {
  hits.push(req.url)
  const viaMirror = req.url.startsWith('/mirror/')
  if (!viaMirror && killDirect) {
    req.socket.destroy()
    return
  }
  const status = viaMirror ? failMirror : failDirect
  if (status) {
    res.writeHead(status)
    res.end('bad gateway')
    return
  }
  if (!viaMirror && req.url !== '/announcement.json') {
    res.writeHead(404)
    res.end()
    return
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(rawBody ?? JSON.stringify(payload))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

const port = server.address().port
const directUrl = `http://127.0.0.1:${port}/announcement.json`
const mirrorUrl = `http://127.0.0.1:${port}/mirror/` // 故意带尾斜径：验证拼接时会被规整
const goodAnnouncement = () => ({ version: 1, title: '第一条', body: '正文', date: '2026-12-23' })

// 每个用例一份新服务实例；getConfig 读的是可变对象，用例里随时改开关和地址。
function makeService(announcement = {}, { emit } = {}) {
  const emitted = []
  const warns = []
  const config = { announcement: { enabled: true, mirror: '', source: directUrl, ...announcement } }
  const svc = createAnnouncement({
    getConfig: () => config,
    log: { info() {}, warn: (message) => warns.push(message) },
    emit: emit || ((type, params) => emitted.push({ type, params })),
  })
  return { svc, config, emitted, warns }
}

beforeEach(() => {
  payload = goodAnnouncement()
  rawBody = null
  failDirect = 0
  failMirror = 0
  killDirect = false
  hits = []
  rmSync(stateFile, { force: true })
})

after(async () => {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
  rmSync(tmp, { recursive: true, force: true })
})

// ---- 拉取与广播 ----

test('首次拉取：算新、广播一次、fresh 为真、状态落盘', async () => {
  const { svc, emitted } = makeService()
  const r = await svc.tick()
  assert.deepEqual(r, { ok: true, changed: true, announcement: payload })
  assert.deepEqual(emitted, [{ type: 'announcement', params: { announcement: payload, fresh: true } }])
  const g = svc.get()
  assert.equal(g.ok, true)
  assert.equal(g.enabled, true)
  assert.deepEqual(g.announcement, payload)
  assert.equal(g.fresh, true)
  assert.equal(g.error, '')
  assert.ok(g.fetchedAt > 0)
  assert.deepEqual(hits, ['/announcement.json'])
  const st = readState()
  assert.equal(st.version, 1)
  assert.equal(st.ackVersion, 0)
  assert.deepEqual(st.announcement, payload)
  assert.equal(st.error, '')
})

test('同版本重复拉取：ok 但不算新，也不再广播', async () => {
  const { svc, emitted } = makeService()
  await svc.tick()
  const r = await svc.tick()
  assert.deepEqual(r, { ok: true, changed: false, announcement: payload })
  assert.equal(emitted.length, 1)
  assert.equal(hits.length, 2)
})

test('更高版本：重新算新、再广播一次', async () => {
  const { svc, emitted } = makeService()
  await svc.tick()
  await svc.ack()
  assert.equal(svc.get().fresh, false)
  payload = { ...payload, version: 2, title: '第二条' }
  const r = await svc.tick()
  assert.equal(r.changed, true)
  assert.equal(emitted.length, 2)
  assert.deepEqual(emitted[1].params, { announcement: payload, fresh: true })
  assert.equal(svc.get().fresh, true)
})

test('服务端版本回退：不广播，已确认过的公告也不会重新变新', async () => {
  const { svc, emitted } = makeService()
  payload = { ...payload, version: 5 }
  await svc.tick()
  await svc.ack()
  payload = { ...payload, version: 3, title: '回退后的旧公告' }
  const r = await svc.tick()
  assert.equal(r.ok, true)
  assert.equal(r.changed, false)
  assert.equal(emitted.length, 1)
  assert.equal(svc.get().fresh, false)
  assert.deepEqual(svc.get().announcement, payload) // 展示内容跟着服务端走
  assert.equal(readState().version, 5) // 「见过的最高版本」不回退
  assert.equal(readState().ackVersion, 5)
})

test('同进程并发 tick 去重：复用同一次拉取；结束后再调才是新的一次', async () => {
  const { svc, emitted } = makeService()
  const first = svc.tick()
  const second = svc.tick()
  assert.equal(first, second)
  await first
  assert.equal(hits.length, 1)
  assert.equal(emitted.length, 1)
  await svc.tick()
  assert.equal(hits.length, 2)
})

test('tick 带 maxAgeMs：上次拉取成功且未过期时不回源；失败过的缓存不作数', async () => {
  const { svc } = makeService()
  await svc.tick()
  const n = hits.length
  assert.deepEqual(await svc.tick({ maxAgeMs: 60_000 }), { ok: true, changed: false, cached: true })
  assert.equal(hits.length, n)
  failDirect = 503
  assert.equal((await svc.tick()).ok, false)
  const m = hits.length
  const r3 = await svc.tick({ maxAgeMs: 60_000 })
  assert.equal(r3.ok, false)
  assert.equal(r3.cached, undefined)
  assert.ok(hits.length > m)
})

test('广播回调抛错不影响拉取结果', async () => {
  const { svc } = makeService({}, { emit: () => { throw new Error('socket 挂了') } })
  const r = await svc.tick()
  assert.equal(r.ok, true)
  assert.equal(r.changed, true)
  assert.equal(svc.get().fresh, true)
})

test('字段清洗：超长截断，缺 title 用默认值，非字符串转字符串', async () => {
  payload = { version: '7', title: 't'.repeat(500), body: 'b'.repeat(9000), date: 'd'.repeat(50) }
  const { svc } = makeService()
  const { announcement } = await svc.tick()
  assert.deepEqual(announcement, { version: 7, title: 't'.repeat(120), body: 'b'.repeat(8000), date: 'd'.repeat(20) })
  payload = { version: 8, body: 1 }
  assert.deepEqual((await svc.tick()).announcement, { version: 8, title: '公告', body: '1', date: '' })
})

// ---- 确认（ack） ----

test('ack：fresh 变假并落盘；别的服务实例（另一个 DSH 进程）读到同一结果', async () => {
  const { svc } = makeService()
  await svc.tick()
  assert.equal(svc.get().fresh, true)
  const g = await svc.ack()
  assert.equal(g.fresh, false)
  assert.equal(readState().ackVersion, 1)
  const other = makeService().svc // 新实例、不重新拉取，只读盘
  assert.equal(other.get().fresh, false)
  assert.deepEqual(other.get().announcement, payload)
})

test('ack 幂等；没有公告时 ack 不落盘', async () => {
  const { svc } = makeService()
  assert.equal((await svc.ack()).fresh, false)
  assert.equal(existsSync(stateFile), false)
  await svc.tick()
  await svc.ack()
  await svc.ack()
  assert.equal(readState().ackVersion, 1)
})

// ---- 开关与故障 ----

test('开关：默认开；关掉后不发请求，get 也不再暴露公告', async () => {
  const { svc, config } = makeService({ enabled: undefined })
  assert.equal(svc.get().enabled, true)
  await svc.tick()
  assert.equal(hits.length, 1)
  config.announcement.enabled = false
  assert.deepEqual(await svc.tick(), { ok: false, disabled: true })
  assert.equal(hits.length, 1)
  const g = svc.get()
  assert.equal(g.enabled, false)
  assert.equal(g.announcement, null)
  assert.equal(g.fresh, false)
  assert.equal(g.error, '')
})

test('坏响应（缺 version / 非 JSON / HTTP 500）：ok=false、error 落盘、不广播', async () => {
  const { svc, emitted, warns } = makeService()
  await svc.tick()
  await svc.ack()
  const cached = svc.get().announcement

  payload = { title: '没有版本号', body: '正文', date: '' }
  const r1 = await svc.tick()
  assert.equal(r1.ok, false)
  assert.match(r1.error, /version/)
  assert.equal(svc.get().error, r1.error)
  assert.equal(readState().error, r1.error)
  assert.equal(warns.length, 1)
  assert.match(warns[0], /version/)

  rawBody = '<html>不是 JSON</html>'
  assert.equal((await svc.tick()).ok, false)
  assert.notEqual(svc.get().error, '')

  rawBody = null
  failDirect = 500
  const r3 = await svc.tick()
  assert.deepEqual(r3, { ok: false, error: 'HTTP 500' })
  assert.equal(readState().error, 'HTTP 500')

  // 连拉三次都失败：旧公告原样留着，不广播，ackVersion 不动。
  assert.deepEqual(svc.get().announcement, cached)
  assert.equal(svc.get().fresh, false)
  assert.equal(emitted.length, 1)
  assert.equal(readState().ackVersion, 1)
})

test('连接被掐断：ok=false、error 落盘、已缓存的公告仍可展示', async () => {
  const { svc } = makeService()
  await svc.tick()
  killDirect = true
  const r = await svc.tick()
  assert.equal(r.ok, false)
  assert.ok(r.error)
  assert.equal(readState().error, r.error)
  assert.deepEqual(svc.get().announcement, payload)
})

test('状态文件损坏：当空状态重新开始，坏文件留证', async () => {
  writeFileSync(stateFile, '{ 半截 JSON')
  const { svc } = makeService()
  const g0 = svc.get()
  assert.equal(g0.announcement, null)
  assert.equal(g0.fresh, false)
  const r = await svc.tick()
  assert.equal(r.changed, true)
  assert.equal(readState().version, 1)
  const leftovers = readdirSync(tmp).filter((name) => name.startsWith('announcement.json.corrupt-'))
  assert.equal(leftovers.length, 1)
})

// ---- 镜像 ----

test('镜像优先：镜像通就只打镜像（尾斜杠会被规整），不碰源站', async () => {
  const { svc } = makeService({ mirror: mirrorUrl })
  assert.equal((await svc.tick()).ok, true)
  assert.deepEqual(hits, [`/mirror/${directUrl}`])
})

test('镜像失败自动退直连：先镜像后源站，结果 ok、error 为空，失败只记一条告警', async () => {
  failMirror = 502
  const { svc, warns } = makeService({ mirror: mirrorUrl })
  const r = await svc.tick()
  assert.equal(r.ok, true)
  assert.equal(r.changed, true)
  assert.deepEqual(hits, [`/mirror/${directUrl}`, '/announcement.json'])
  assert.equal(svc.get().error, '')
  assert.equal(readState().error, '')
  assert.equal(warns.length, 1)
  assert.match(warns[0], /HTTP 502/)
})
