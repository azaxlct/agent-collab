import fs, { type BigIntStats } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { readStableFile } from './files.ts'
import { Invalid } from './protocol.ts'

// 清单跨平台流转。禁用盘符、备用数据流、设备名和会被另一平台折叠的路径段。
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i
export function isMaterialPath(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && value.isWellFormed() &&
    value.split('/').every(part => part && Buffer.byteLength(part) <= 255 &&
      !/[<>:"\\|?*\x00-\x1f\x7f]|[. ]$/.test(part) && !device.test(part))
}

export function readSource(root: string, path: string): Buffer {
  if (typeof root !== 'string' || !root.isWellFormed() || !isAbsolute(root) || root.includes('\0') ||
    (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(root)))
    throw new Invalid('请指定获准材料目录的本机绝对路径')
  if (!isMaterialPath(path)) throw new Invalid('材料须使用规范的相对路径，子目录以 / 分隔')

  const parts = path.split('/')
  const name = parts.pop()!
  const folders = [resolve(root)]
  for (const part of parts) folders.push(join(folders.at(-1)!, part))
  const identities: BigIntStats[] = []
  // O_NOFOLLOW 只保护最后一个路径段，打开前后与读取结束时都需复核根和各级目录。
  function checkFolders() {
    for (const [i, folder] of folders.entries()) {
      const stat = fs.lstatSync(folder, { bigint: true })
      if (!stat.isDirectory()) throw new Invalid('材料根和子目录须为实际目录，不能使用链接')
      const prior = identities[i] ??= stat
      if (stat.dev !== prior.dev || stat.ino !== prior.ino || stat.birthtimeNs !== prior.birthtimeNs)
        throw new Invalid('材料目录在读取时发生变化，请重新核对')
    }
  }
  return readStableFile(join(folders.at(-1)!, name), checkFolders, 'asset')
}
