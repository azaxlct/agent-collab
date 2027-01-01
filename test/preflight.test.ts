import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { preflight } from '../server/preflight.ts'
import { Queue } from '../server/queue.ts'

const windows = process.platform === 'win32'
// 普通 Windows 账号无需开启开发者模式即可创建目录联接和文件硬链接。
const linkFile = windows ? fs.linkSync : fs.symlinkSync

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), 'collab-preflight-'))
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  const dist = join(root, 'dist')
  const home = join(root, 'space #1%')
  const exchange = join(home, 'exchange')
  const db = (name: string) => join(home, 'private', name + '.sqlite')
  fs.mkdirSync(join(dist, 'assets'), { recursive: true })
  fs.writeFileSync(join(dist, 'index.html'), '<script src="/assets/a.js"></script><link href="/assets/b.css">')
  fs.writeFileSync(join(dist, 'assets/a.js'), 'export {}')
  fs.writeFileSync(join(dist, 'assets/b.css'), 'body{}')
  const check = async (name = 'workspace', dir = exchange) =>
    (await preflight(home, dir, dist)).find((c) => c.name === name)!
  return { root, dist, home, exchange, db, check }
}

test('首次自检不创建工作区，缺失构建文件时指出修复命令', async (t) => {
  const { dist, home, exchange, check } = fixture(t)
  const checks = await preflight(home, exchange, dist)
  assert.deepEqual(checks.filter((c) => !c.ok), [])
  assert.equal(fs.existsSync(home), false)
  fs.unlinkSync(join(dist, 'assets/a.js'))
  assert.match((await check('build')).message, /npm run build/)
  fs.unlinkSync(join(dist, 'index.html'))
  assert.equal((await check('build')).ok, false)
  assert.equal(fs.existsSync(home), false)
})

test('静默启动只跳过页面构建检查，工作区不完整时仍拒绝启动', async (t) => {
  const { dist, home, exchange, db } = fixture(t)
  fs.rmSync(dist, { recursive: true })
  const regular = await preflight(home, exchange, dist)
  assert.equal(regular.find((c) => c.name === 'build')?.ok, false)
  const headless = await preflight(home, exchange, dist, true)
  assert.deepEqual(headless, regular.filter((c) => c.name !== 'build'))
  assert.ok(headless.every((c) => c.ok))
  assert.equal(fs.existsSync(home), false)
  new Queue(home).close()
  fs.unlinkSync(db('relay'))
  const broken = await preflight(home, exchange, dist, true)
  assert.equal(broken.find((c) => c.name === 'workspace')?.ok, false)
  assert.equal(fs.existsSync(db('relay')), false)
})

test('自检识别链接、未建目录的真实路径重叠及旧输入快照，不接收投件', async (t) => {
  const { home, exchange, root, check } = fixture(t)
  fs.mkdirSync(exchange, { recursive: true })
  const alias = join(root, 'alias')
  fs.symlinkSync(home, alias, windows ? 'junction' : 'dir')
  assert.equal((await check('workspace', alias)).ok, false)
  assert.equal((await check('workspace', join(alias, 'private', 'out'))).ok, false)
  assert.equal((await check('workspace', home)).ok, false)
  assert.equal((await check('workspace', join(alias, 'other'))).ok, true)
  assert.equal((await check('workspace', join(home, 'private-copy'))).ok, true)
  if (windows) {
    assert.equal((await check('workspace', join(home, 'PRIVATE', 'out'))).ok, false)
    assert.equal(fs.existsSync(join(home, 'private')), false)
  }
  fs.writeFileSync(join(exchange, 'one.task.json'), '{"from":"dot","title":"1","body":"ok"}')
  assert.equal((await check()).ok, true)
  assert.deepEqual(fs.readdirSync(exchange), ['one.task.json'])
  fs.writeFileSync(join(exchange, 'one.input.json'), '{}')
  assert.equal((await check()).ok, false)
  assert.deepEqual(fs.readdirSync(home), ['exchange'])
})

test('无法写入共享目录或创建缺失的私有目录时停止', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('需要普通用户的 POSIX 权限')
  const { home, exchange, check } = fixture(t)
  fs.mkdirSync(exchange, { recursive: true })
  for (const folder of [home, exchange]) {
    fs.chmodSync(folder, 0o500)
    try {
      assert.equal((await check()).ok, false)
    } finally {
      fs.chmodSync(folder, 0o700)
    }
  }
  assert.equal((await check()).ok, true)
})

test('旧库只读检查不创建辅助文件，缺库、错库和链接均阻止启动', async (t) => {
  const { home, root, db, check } = fixture(t)
  new Queue(home).close()
  const alias = join(home, 'PRIVATE')
  if (fs.existsSync(alias)) {
    assert.equal((await check('workspace', alias)).ok, false)
    assert.throws(() => new Queue(home, Date.now, alias).close(), /不得重叠/)
  }
  const snapshot = () => fs.readdirSync(join(home, 'private')).sort().map((name) => {
    const file = join(home, 'private', name)
    return [name, fs.statSync(file, { bigint: true }).mtimeNs, fs.readFileSync(file)]
  })
  const before = snapshot()
  assert.equal((await check()).ok, true)
  assert.deepEqual(snapshot(), before)
  const saved = join(root, 'saved')
  fs.renameSync(db('relay'), saved)
  assert.equal((await check()).ok, false)
  assert.equal(fs.existsSync(db('relay')), false)
  linkFile(saved, db('relay'))
  assert.equal((await check()).ok, false)
  fs.unlinkSync(db('relay'))
  const other = join(root, 'other')
  new Queue(other).close()
  fs.copyFileSync(join(other, 'private', 'relay.sqlite'), db('relay'))
  assert.match((await check()).message, /不匹配/)
  fs.writeFileSync(db('relay'), 'invalid')
  assert.equal((await check()).ok, false)
})

test('自检不恢复或改动事务日志，日志链接与缺失原库均需先核实', async (t) => {
  const { home, db, check } = fixture(t)
  new Queue(home).close()
  const journal = db('tasks') + '-journal'
  fs.writeFileSync(journal, 'unfinished')
  const pending = await check()
  assert.equal(pending.ok, true)
  assert.match(pending.message, /启动时再核对/)
  assert.equal(fs.readFileSync(journal, 'utf8'), 'unfinished')
  fs.unlinkSync(journal)
  linkFile(db('tasks'), journal)
  assert.equal((await check()).ok, false)
  fs.unlinkSync(journal)
  fs.unlinkSync(db('tasks'))
  fs.unlinkSync(db('relay'))
  fs.writeFileSync(journal, 'unfinished')
  assert.equal((await check()).ok, false)
})
