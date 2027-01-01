import {
  accessSync, constants, lstatSync, readdirSync, readFileSync, realpathSync, statSync
} from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { directoryKey } from './files.ts'

export type Check = { name: string; ok: boolean; message: string }
const { R_OK, W_OK, X_OK } = constants
const info = (file: string) => lstatSync(file, { throwIfNoEntry: false })

function checkBuild(dist: string) {
  const page = join(dist, 'index.html')
  if (!info(page)?.isFile()) return false
  const html = readFileSync(page, 'utf8')
  const assets = Array.from(html.matchAll(/\b(?:src|href)=["'](\/assets\/[^"']+)["']/g), (m) => m[1])
  if (!assets.some((p) => p.endsWith('.js')) || !assets.some((p) => p.endsWith('.css'))) return false
  return assets.every((asset) => {
    if (!/^\/assets\/[\w-]+\.\w+$/.test(asset)) return false
    const file = join(dist, asset)
    const stat = lstatSync(file)
    accessSync(file, R_OK)
    return stat.isFile() && stat.size > 0
  })
}

// 新目录只查最近的既有父目录，不能在自检时创建工作区或收件。
function directory(path: string) {
  if (!isAbsolute(path)) throw new Error('目录必须使用绝对路径')
  const current = info(path)
  if (current && !current.isDirectory()) throw new Error('共享区和私有区必须是实际目录，不能使用链接')
  let parent = path
  while (!info(parent)) {
    const next = dirname(parent)
    if (next === parent) throw new Error('找不到工作区所在的磁盘或根目录')
    parent = next
  }
  if (!statSync(parent).isDirectory()) throw new Error('工作区父路径不是目录')
  accessSync(parent, (current ? R_OK : 0) | W_OK | X_OK)
  return directoryKey(join(realpathSync.native(parent), relative(parent, path)))
}

async function checkWorkspace(home: string, exchange: string) {
  const storage = join(home, 'private')
  const privatePath = directory(storage), sharedPath = directory(exchange)
  if (privatePath.startsWith(sharedPath) || sharedPath.startsWith(privatePath))
    throw new Error('私有目录与共享目录不得重叠')

  const app = join(storage, 'tasks.sqlite'), relay = join(storage, 'relay.sqlite')
  let pending = false
  for (const base of [join(storage, 'owner.sqlite'), app, relay]) {
    for (const suffix of ['', '-wal', '-journal', '-shm']) {
      const path = base + suffix
      const file = info(path)
      if (!file) continue
      if (!file.isFile() || file.nlink !== 1) throw new Error('数据库及日志必须是独立普通文件')
      accessSync(path, R_OK | W_OK)
      if (suffix && !info(base)) throw new Error('仅余数据库辅助文件，请先恢复原工作区')
      if (suffix === '-wal' || suffix === '-journal') pending = true
    }
  }
  if (!!info(app) !== !!info(relay)) throw new Error('数据库不完整，请恢复同一时点的两个库')
  const files = info(exchange) ? readdirSync(exchange) : []
  if (!info(app)) {
    if (files.some((f) => f.endsWith('.input.json')))
      throw new Error('共享目录已有输入快照但缺少任务库，请恢复原工作区')
    return '新工作区的目录权限可用，启动时创建账本'
  }

  // immutable 不创建 WAL 辅助文件，也看不到未合并的页。不要误判崩溃后需要恢复的库。
  if (pending) return '数据库文件成对存在，检测到事务日志，启动时再核对账本'
  const { DatabaseSync } = await import('node:sqlite')
  function inspect(file: string, sql: string) {
    const uri = pathToFileURL(file)
    uri.searchParams.set('immutable', '1')
    const db = new DatabaseSync(uri.href, { readOnly: true })
    try {
      if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok')
        throw new Error('数据库检查未通过')
      return db.prepare(sql).get()?.id
    } finally {
      db.close()
    }
  }
  const ledger = inspect(app, 'SELECT ledger AS id FROM settings WHERE singleton=1')
  const id = inspect(relay, 'SELECT ledger_id AS id FROM ledger_schema ORDER BY version DESC LIMIT 1')
  if (!ledger || ledger !== id) throw new Error('两个数据库的账本标识不匹配，请恢复原工作区')
  return '目录可读写，数据库配对检查通过'
}

export async function preflight(
  home: string,
  exchange: string,
  dist = fileURLToPath(new URL('../dist/', import.meta.url)),
  headless = false
): Promise<Check[]> {
  const checks: Check[] = []
  const [major, minor] = process.versions.node.split('.').map(Number)
  const node = major === 24 && minor >= 19
  checks.push({ name: 'node', ok: node, message: node ? process.version : '请使用 Node.js 24.19.0 或更新的 24.x' })
  try {
    const { DatabaseSync } = await import('node:sqlite')
    new DatabaseSync(':memory:').close()
    checks.push({ name: 'sqlite', ok: true, message: '内置 SQLite 可用' })
  } catch {
    checks.push({ name: 'sqlite', ok: false, message: '无法使用内置 SQLite，请检查 Node.js 运行环境' })
  }
  try {
    await import('./service.ts')
    checks.push({ name: 'dependencies', ok: true, message: '文件监听和本地中继依赖可用' })
  } catch {
    checks.push({ name: 'dependencies', ok: false, message: '服务依赖加载失败，请检查 Node.js 并执行 npm ci --ignore-scripts' })
  }
  if (!headless) {
    let built = false
    try {
      built = checkBuild(dist)
    } catch {
      // 缺少文件和文件不可读都需要重新检查构建产物。
    }
    checks.push({ name: 'build', ok: built, message: built ? '工作台页面与资源可用' : '页面或资源不可用，请执行 npm run build' })
  }
  try {
    checks.push({ name: 'workspace', ok: true, message: await checkWorkspace(home, exchange) })
  } catch (error) {
    const message = error instanceof Error && !('code' in error)
      ? error.message
      : '请检查目录与数据库的读写权限、文件完整性和恢复状态'
    checks.push({ name: 'workspace', ok: false, message })
  }
  return checks
}
