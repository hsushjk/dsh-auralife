// 一键备份：把整个数据目录全量打成一个 zip 让主人下载。
// 零依赖（src/core/zip.js 自写容器）；不做任何筛选——数据目录里的每个文件都进包。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from '../../core/store.js'
import { buildZip } from '../../core/zip.js'

const TEXT_FILE = /\.(json|jsonl|md|txt|log|csv)$/i // 这些压一遍能小一个量级；图片音频直接 STORE

function walk(root, dir = '', out = []) {
  const abs = dir ? join(root, dir) : root
  for (const ent of readdirSync(abs, { withFileTypes: true })) {
    const rel = dir ? `${dir}/${ent.name}` : ent.name
    if (ent.isDirectory()) walk(root, rel, out)
    else if (ent.isFile()) out.push(rel)
  }
  return out
}

export function register(router, ctx) {
  const { requireOwner, log, VERSION } = ctx
  const { memory } = ctx.deps

  router.add('POST', 'api/backup', async (req, res) => {
    const me = requireOwner(req, res); if (!me) return
    const root = dataDir('.')
    const files = walk(root)
    const stamp = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const zipName = `auralife-backup-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`
    let totalBytes = 0
    for (const f of files) totalBytes += statSync(join(root, f)).size
    const manifest = [
      'AuraLife 数据备份（全量）',
      `生成时间：${stamp.toLocaleString('zh-CN', { hour12: false })}`,
      `插件版本：v${VERSION}`,
      `文件数：${files.length}（原始共 ${totalBytes} 字节）`,
      `记忆统计：${JSON.stringify(memory ? memory.stats() : null)}`,
      '',
      '数据目录里的所有文件都在这个包里，没有筛选。',
      '恢复方法：停用插件（或退出 DSH），把压缩包里的 auralife-backup-…/ 覆盖到数据目录 auralife/，再启动。',
    ].join('\n')
    const entries = [{ name: `${zipName}/manifest.txt`, data: Buffer.from(manifest, 'utf8'), deflate: true }]
    for (const rel of files) {
      try {
        entries.push({ name: `${zipName}/${rel}`, data: readFileSync(join(root, rel)), deflate: TEXT_FILE.test(rel) })
      } catch (error) {
        // 备份瞬间撞上原子写的 rename 窗口这类情况：跳过并记日志，不中断整体
        log.warn(`备份：跳过读不到的 ${rel}：${error.message}`)
      }
    }
    const zip = buildZip(entries, { at: stamp })
    log.info(`备份：${files.length} 个文件，原始 ${totalBytes} 字节，打包后 ${zip.length} 字节`)
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${zipName}.zip"`,
      'cache-control': 'no-store',
    })
    res.end(zip)
  })
}
