// 零依赖 ZIP 打包器，只给一键备份用：文本类条目 deflate，图片音频本来就是
// 压缩格式，直接 STORE 省 CPU。只写不读——恢复靠用户自己解压覆盖。
import { deflateRawSync } from 'node:zlib'

const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()

function crc32(buf) {
  let c = -1
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

function dosDateTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)
  const year = Math.max(1980, d.getFullYear())
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  return { time, date }
}

// entries: [{ name, data: Buffer, deflate?: boolean }]；文件名按 UTF-8 写（置 0x0800 标志）
export function buildZip(entries, { at = new Date() } = {}) {
  const { time, date } = dosDateTime(at)
  const local = []
  const central = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(String(e.name), 'utf8')
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data)
    const crc = crc32(data)
    let method = 0
    let payload = data
    if (e.deflate) {
      const z = deflateRawSync(data, { level: 9 })
      if (z.length < data.length) { method = 8; payload = z }
    }
    const start = offset
    const h = Buffer.alloc(30)
    h.writeUInt32LE(0x04034b50, 0)
    h.writeUInt16LE(20, 4) // PKZIP 2.0，够所有解压器认
    h.writeUInt16LE(0x0800, 6) // 文件名是 UTF-8
    h.writeUInt16LE(method, 8)
    h.writeUInt16LE(time, 10)
    h.writeUInt16LE(date, 12)
    h.writeUInt32LE(crc, 14)
    h.writeUInt32LE(payload.length, 18)
    h.writeUInt32LE(data.length, 22)
    h.writeUInt16LE(name.length, 26)
    h.writeUInt16LE(0, 28) // 无 extra 字段
    local.push(h, name, payload)
    offset += 30 + name.length + payload.length

    const c1 = Buffer.alloc(46)
    c1.writeUInt32LE(0x02014b50, 0)
    c1.writeUInt16LE(20, 4) // 制作版本
    c1.writeUInt16LE(20, 6) // 需要版本
    c1.writeUInt16LE(0x0800, 8)
    c1.writeUInt16LE(method, 10)
    c1.writeUInt16LE(time, 12)
    c1.writeUInt16LE(date, 14)
    c1.writeUInt32LE(crc, 16)
    c1.writeUInt32LE(payload.length, 20)
    c1.writeUInt32LE(data.length, 24)
    c1.writeUInt16LE(name.length, 28)
    // 30-41（注释/盘号/内部属性）与 42 前 4 字节外部属性保持零
    c1.writeUInt32LE(start, 42) // 本条 local header 的偏移
    central.push(c1, name)
  }
  const cdSize = central.reduce((s, b) => s + b.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(cdSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...central, end])
}
