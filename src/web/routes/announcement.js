// 云公告路由：拉取与去重标记全在服务端，客户端只读 + 确认。
export function register(router, ctx) {
  const { json, requireUser, requireOwner, deps } = ctx
  const announcement = () => deps?.announcement

  router.add('GET', 'api/announcement', async (req, res) => {
    const me = requireUser(req, res); if (!me) return
    const svc = announcement()
    if (!svc) return json(res, { ok: false, reason: '公告服务未加载' })
    // 打开页面就触发一次拉取：60s 内拉过就回缓存，别让每次刷新都去打源站。
    // 最多等 6s，等不到就先回已缓存状态；拉取继续，结果经 WS/SSE 广播给在线端。
    await Promise.race([
      svc.tick({ maxAgeMs: 60_000 }).catch(() => {}),
      new Promise((done) => setTimeout(done, 6000)),
    ])
    return json(res, svc.get())
  })

  // 某一端弹过窗之后确认：任何一端 ack 过，其它端就不再弹（服务端一份标记）。
  router.add('POST', 'api/announcement/ack', async (req, res) => {
    const me = requireUser(req, res); if (!me) return
    const svc = announcement()
    if (!svc) return json(res, { ok: false, reason: '公告服务未加载' })
    // ack 是异步写盘（进锁），必须等它落完再回包：否则 Promise 序列化成 {}，且客户端紧跟的 GET 可能还读到 fresh。
    return json(res, await svc.ack())
  })

  // 设置页「立即检查」：无视缓存节流，强行回源拉一次。
  router.add('POST', 'api/announcement/check', async (req, res) => {
    const me = requireOwner(req, res); if (!me) return
    const svc = announcement()
    if (!svc) return json(res, { ok: false, reason: '公告服务未加载' })
    const r = await svc.tick().catch((error) => ({ ok: false, error: String(error?.message || error) }))
    return json(res, { ...r, current: svc.get() })
  })
}
