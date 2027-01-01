import fs, { constants, type BigIntStats } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { Invalid, taskId } from './protocol.ts'

const maxBytes = 128 * 1024
export const maxAssetBytes = 8 * 1024 * 1024
export const maxPackageBytes = 16 * 1024 * 1024
export const assetKeyPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/
const suffix = /\.(task|result|receipt|input|inputs|actual)\.json$/
const filename = new RegExp('^[A-Za-z0-9][A-Za-z0-9_-]{0,63}' + suffix.source)
const precise = { bigint: true } as const

// 新单可跨系统搬移。旧单在原平台仍能读取，Windows 不能把这些名字当成文件打开。
export function requirePortableId(id: string) {
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id))
    throw new Invalid('编号不能是 Windows 保留设备名，请加上前缀或后缀')
}

export function assetName(id: string, key: string) {
  requirePortableId(taskId(id))
  if (typeof key !== 'string' || !assetKeyPattern.test(key))
    throw new Invalid('材料编号须以字母或数字开头，限 32 位字母、数字、下划线或短横线')
  return id + '.asset-' + key + '.bin'
}

// 在自检和实际开库时使用同一规则。未创建的 Windows 路径还没有规范的盘符和目录大小写。
export function directoryKey(path: string) {
  return join(process.platform === 'win32' ? path.toLowerCase() : path, sep)
}

function local<T>(operation: string, fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (!code) throw error
    // 客户端只需要知道操作和错误类别，避免系统异常携带完整私人路径。
    throw Object.assign(new Error(operation + '失败（' + code + '）'), { code })
  }
}

function same(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
}

function unchanged(before: BigIntStats, after: BigIntStats) {
  if (
    !same(before, after) ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs ||
    after.nlink !== 1n
  ) {
    throw new Error('共享文件在操作期间发生变化，请重新核对')
  }
}

// 同时校验路径与已打开的描述符，避免在目录或同名文件被替换后交出旧内容。
export function readStableFile(file: string, checkFolder: () => void, kind: 'json' | 'asset') {
  return local(kind === 'json' ? '读取共享文件' : '读取材料', () => {
    checkFolder()
    const before = fs.lstatSync(file, precise)
    if (!before.isFile() || before.nlink !== 1n) throw new Error('只接受无其他链接的普通文件')
    if (kind === 'json' && before.size > maxBytes) throw new Error('共享文件不能超过 128 KiB')
    if (before.size > maxAssetBytes) throw new Error('单份材料不能超过 8 MiB')
    const fd = fs.openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      checkFolder()
      unchanged(before, fs.fstatSync(fd, precise))
      // 即使文件突然增长，读取量仍受限。额外的一字节用于检测追加。
      const data = Buffer.alloc(Number(before.size) + 1)
      let length = 0
      while (length < data.length) {
        const n = fs.readSync(fd, data, length, data.length - length, null)
        if (!n) break
        length += n
      }
      unchanged(before, fs.fstatSync(fd, precise))
      unchanged(before, fs.lstatSync(file, precise))
      checkFolder()
      if (length !== Number(before.size)) throw new Error('共享文件读取不完整，请重新核对')
      const bytes = data.subarray(0, length)
      if (kind === 'json' && !isUtf8(bytes)) throw new Error('共享文件不是有效的 UTF-8 文本')
      return bytes
    } finally {
      fs.closeSync(fd)
    }
  })
}

export class Exchange {
  readonly folder: string
  readonly #root: BigIntStats

  constructor(folder: string) {
    if (typeof folder !== 'string' || !isAbsolute(folder) || folder.includes('\0')) {
      throw new Error('共享目录必须是有效的绝对路径')
    }
    this.folder = resolve(folder)
    this.#root = local('打开共享目录', () => {
      fs.mkdirSync(dirname(this.folder), { recursive: true, mode: 0o700 })
      try {
        fs.mkdirSync(this.folder, { mode: 0o700 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      const root = fs.lstatSync(this.folder, precise)
      if (!root.isDirectory()) throw new Error('共享目录必须是实际目录，不能使用符号链接')
      return root
    })
  }

  #checkRoot() {
    const root = fs.lstatSync(this.folder, precise)
    if (!root.isDirectory() || !same(root, this.#root)) {
      throw new Error('共享目录已被替换，请核对目录后重启服务')
    }
  }

  #path(name: string) {
    if (typeof name !== 'string' || !filename.test(name)) throw new Error('共享文件名不符合规则')
    if (process.platform === 'win32') requirePortableId(name.split('.')[0])
    return join(this.folder, name)
  }

  // A marker can appear after a retry was approved. Check its presence
  // without following links or reading another writer's partial data.
  hasPendingWrite(id: string): boolean {
    return this.#hasAny(id, ['.result.part', '.receipt.part'])
  }

  hasReplyFiles(id: string): boolean {
    return this.hasPendingWrite(id) || this.#hasAny(id, ['.result.json', '.receipt.json'])
  }

  #hasAny(id: string, suffixes: string[]): boolean {
    return local('检查同号文件', () => {
      this.#checkRoot()
      if (process.platform === 'win32') requirePortableId(id)
      const base = join(this.folder, taskId(id))
      return suffixes.some(
        (suffix) => fs.lstatSync(base + suffix, { throwIfNoEntry: false }) !== undefined
      )
    })
  }

  #list(pattern: RegExp): string[] {
    return local('列出共享文件', () => {
      this.#checkRoot()
      // 识别后缀即可，保留异常任务号，由读取方指出问题。
      const result = fs.readdirSync(this.folder).filter((name) => pattern.test(name)).sort()
      this.#checkRoot()
      return result
    })
  }

  list() {
    return this.#list(suffix)
  }

  listAssets() {
    return this.#list(/\.asset-.*\.bin$/is)
  }

  read(name: string): string {
    return readStableFile(this.#path(name), () => this.#checkRoot(), 'json').toString('utf8')
  }

  readAsset(id: string, key: string): Buffer {
    const file = join(this.folder, assetName(id, key))
    return readStableFile(file, () => this.#checkRoot(), 'asset')
  }

  publishAsset(id: string, key: string, bytes: Buffer): void {
    local('发布材料', () => {
      const file = join(this.folder, assetName(id, key))
      if (!Buffer.isBuffer(bytes) || bytes.length > maxAssetBytes)
        throw new Invalid('单份材料须为 8 MiB 以内的字节数据')
      this.#publish(file, bytes, 'asset')
    })
  }

  publish(name: string, text: string): void {
    local('发布共享文件', () => {
      const file = this.#path(name)
      if (typeof text !== 'string' || Buffer.byteLength(text) > maxBytes) {
        throw new Error('共享文件必须是 128 KiB 以内的 UTF-8 文本')
      }
      const bytes = Buffer.from(text)
      if (bytes.toString('utf8') !== text) throw new Error('共享文件含无效的 Unicode 字符')
      this.#publish(file, bytes, 'json')
    })
  }

  #publish(file: string, bytes: Buffer, kind: 'json' | 'asset') {
    this.#checkRoot()
    const compare = () => {
      const prior = readStableFile(file, () => this.#checkRoot(), kind)
      if (!prior.equals(bytes)) throw new Error('同名共享文件内容不同，已保留原件')
    }
    // 重放已有文件只读比对，避免反复创建临时文件、触发目录监听。
    if (fs.lstatSync(file, { throwIfNoEntry: false })) return compare()
    const tmp = join(this.folder, '.' + randomUUID() + '.tmp')
    const fd = fs.openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600
    )
    try {
      this.#checkRoot()
      fs.writeFileSync(fd, bytes)
      fs.fsyncSync(fd)
      this.#checkRoot()
      unchanged(fs.fstatSync(fd, precise), fs.lstatSync(tmp, precise))
      try {
        // rename 会覆盖另一位写入者的结果。link 原子占用最终文件名，已存在则只读比对。
        fs.linkSync(tmp, file)
        if (!same(fs.fstatSync(fd, precise), fs.lstatSync(file, precise))) {
          throw new Error('共享文件在发布时发生变化，请重新核对')
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        compare()
      }
    } finally {
      try {
        this.#checkRoot()
        if (same(fs.fstatSync(fd, precise), fs.lstatSync(tmp, precise))) fs.unlinkSync(tmp)
      } finally {
        fs.closeSync(fd)
      }
    }
  }
}
