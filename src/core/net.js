// 外网资源防护与抓取。两条线：assertPublicUrl 只放行公网 URL（拦本机/内网，防 SSRF）；
// fetchImage 把 base64://、http(s)、本地路径统一成图片字节，全程限流大小。
import { readFileSync, statSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { fileURLToPath } from 'node:url'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

const MAX_REDIRECTS = 5

// IPv4 私有/保留段：区间比较，比逐字节拆更直观。
const ipv4 = (s) => {
  const parts = s.split('.')
  if (parts.length !== 4) return null
  const nums = parts.map(Number)
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  // >>> 0 转无符号：<< 产生有符号 32 位，首字节 ≥128（如 169.254/192.168）会变负数，区间比较全部失效。
  return (((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0)
}

const ipv4Restricted = (v) => {
  const inRange = (lo, hi) => v >= lo && v <= hi
  return (
    inRange(0x00000000, 0x00ffffff) || // 0.0.0.0/8
    inRange(0x0a000000, 0x0affffff) || // 10.0.0.0/8
    inRange(0x64400000, 0x647fffff) || // 100.64.0.0/10（运营商级 NAT）
    inRange(0x7f000000, 0x7fffffff) || // 127.0.0.0/8
    inRange(0xa9fe0000, 0xa9feffff) || // 169.254.0.0/16（链路本地）
    inRange(0xac100000, 0xac1fffff) || // 172.16.0.0/12
    inRange(0xc0a80000, 0xc0a8ffff) || // 192.168.0.0/16
    v >= 0xe0000000 // 224.0.0.0/4（组播与保留）
  )
}

function isRestrictedIp(address) {
  if (!address) return true
  const ip = String(address).toLowerCase().replace(/^\[|\]$/g, '')
  if (ip.includes(':')) {
    // IPv6：本机回环、ULA(fc/fd)、链路本地(fe80)、全零，以及映射回 IPv4 的私有段。
    if (ip === '::1' || ip === '::') return true
    if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80')) return true
    // IPv4 映射段：URL 解析器会把 ::ffff:127.0.0.1 规范化成 ::ffff:7f00:1，两种写法都要解回 IPv4 判。
    const mapped = ip.match(/^::ffff:(.+)$/)
    if (mapped) {
      const rest = mapped[1]
      const dotted = rest.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
      const v4 = dotted
        ? ipv4(rest)
        : (() => {
            const hex = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
            if (!hex) return null
            return (((parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16)) >>> 0)
          })()
      return v4 === null || ipv4Restricted(v4)
    }
    return false
  }
  const v = ipv4(ip)
  return v === null || ipv4Restricted(v)
}

export async function assertPublicUrl(url) {
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('只允许 http / https')
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost')) throw new Error('不允许访问本机地址')
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((entry) => entry.address)
  if (!addresses.length || addresses.some(isRestrictedIp)) throw new Error('不允许访问内网地址')
  return { parsed, addresses }
}

// 用「已校验过的 IP」固定建连：DNS 校验与实际 TCP 连接之间不再重新解析域名，
// 堵住 DNS 重绑定（校验时是公网、真正连接时被改成内网）。SNI/Host 仍用原域名，证书校验不受影响。
function fetchPinned(parsed, addresses, { signal, maxBytes }) {
  return new Promise((resolve, reject) => {
    const pinned = addresses[0]
    const transport = parsed.protocol === 'https:' ? httpsRequest : httpRequest
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    const req = transport({
      hostname: pinned,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: (parsed.pathname || '/') + (parsed.search || ''),
      method: 'GET',
      servername: isIP(host) ? undefined : host,
      headers: { Host: parsed.host },
      signal,
    })
    let done = false
    const fail = (error) => { if (!done) { done = true; reject(error) } }
    req.on('error', fail)
    req.on('response', (res) => {
      const status = res.statusCode || 0
      if (status >= 300 && status < 400) {
        res.on('error', fail) // drain 期间连接中止也会 emit error，挂上防止未捕获异常
        res.resume()
        if (!done) { done = true; resolve({ redirect: true, status, location: res.headers.location }) }
        return
      }
      const declared = Number(res.headers['content-length'] || 0)
      if (declared > maxBytes) { req.destroy(); fail(new Error('太大了')); return }
      const chunks = []
      let size = 0
      res.on('data', (chunk) => {
        size += chunk.length
        if (size > maxBytes) { req.destroy(); fail(new Error('太大了')); return }
        chunks.push(chunk)
      })
      res.on('error', fail)
      res.on('end', () => {
        if (!done) { done = true; resolve({ redirect: false, ok: status >= 200 && status < 300, status, body: Buffer.concat(chunks) }) }
      })
    })
    req.end()
  })
}

// 抓图：支持 base64:// 前缀、http(s)（过公网校验）、本地绝对路径/文件 URL。
export async function fetchImage(source, options = {}) {
  const maxBytes = options.maxBytes ?? 10 * 1024 * 1024
  const src = String(source || '').trim()
  if (!src) throw new Error('没有地址')

  if (src.startsWith('base64://')) {
    const bytes = Buffer.from(src.slice('base64://'.length), 'base64')
    if (bytes.length > maxBytes) throw new Error('太大了')
    return bytes
  }

  if (/^https?:\/\//.test(src)) {
    const signal = AbortSignal.timeout(options.timeoutMs ?? 20000)
    let currentUrl = src
    for (let redirects = 0; ; redirects++) {
      const { parsed, addresses } = await assertPublicUrl(currentUrl)
      const resp = await fetchPinned(parsed, addresses, { signal, maxBytes })
      if (resp.redirect) {
        if (!resp.location) throw new Error(`HTTP ${resp.status} 缺少跳转地址`)
        if (redirects >= MAX_REDIRECTS) throw new Error('跳转次数过多')
        currentUrl = new URL(resp.location, currentUrl).toString()
        continue
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      if (resp.body.length > maxBytes) throw new Error('太大了')
      return resp.body
    }
  }

  if (options.allowLocal !== false) {
    const localPath = src.startsWith('file://') ? fileURLToPath(src) : src
    const looksAbsolute = /^[a-zA-Z]:[\\/]/.test(localPath) || localPath.startsWith('/')
    if (looksAbsolute) {
      if (statSync(localPath).size > maxBytes) throw new Error('太大了')
      return readFileSync(localPath)
    }
  }

  throw new Error('不认识的地址')
}
