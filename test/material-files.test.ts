import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { assetName, Exchange, maxAssetBytes } from '../server/files.ts'
import { isMaterialPath, readSource } from '../server/material-files.ts'

const windows = process.platform === 'win32'
const directoryLink = windows ? 'junction' : 'dir'
function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), 'collab-material-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = join(root, '材料')
  fs.mkdirSync(source)
  const box = new Exchange(join(root, 'exchange'))
  return { root, source, box }
}

test('子目录原件逐字节交付，二进制与两阶段清单单独对账，同名冲突保留原件', t => {
  const { source, box } = fixture(t)
  const data = Buffer.from([0, 255, 10, 0, 1, 127])
  fs.mkdirSync(join(source, '第一版'))
  fs.writeFileSync(join(source, '第一版', '图 1.png'), data)
  const bytes = readSource(source, '第一版/图 1.png')
  assert.deepEqual(bytes, data)
  box.publishAsset('A-1', 'img_2', bytes)
  const name = assetName('A-1', 'img_2')
  assert.equal(name, 'A-1.asset-img_2.bin')
  const path = join(box.folder, name)
  const before = fs.statSync(path, { bigint: true })
  assert.equal(before.nlink, 1n)
  if (!windows) assert.equal(before.mode & 0o077n, 0n)
  box.publishAsset('A-1', 'img_2', bytes)
  assert.throws(() => box.publishAsset('A-1', 'img_2', Buffer.from('another')), /保留原件/)
  assert.equal(fs.statSync(path, { bigint: true }).ino, before.ino)
  assert.deepEqual(box.readAsset('A-1', 'img_2'), data)
  box.publish('A-1.inputs.json', '[]')
  box.publish('A-1.actual.json', '[]')
  assert.equal(box.read('A-1.inputs.json'), '[]')
  assert.equal(box.read('A-1.actual.json'), '[]')
  assert.throws(() => box.read(name))
  assert.throws(() => box.publish(name, 'replace'))
  assert.deepEqual(box.list(), ['A-1.actual.json', 'A-1.inputs.json'])
  assert.deepEqual(box.listAssets(), [name])
})

test('越界、保留设备名和非规范清单路径均不可作为来源，异常不含私人路径', t => {
  const { root, source, box } = fixture(t)
  fs.writeFileSync(join(root, 'outside'), 'private')
  for (const path of [
    '../outside', './x', 'a/../x', '/x', 'd:/x', 'a\\b', 'file:stream', 'a//b', 'a/', '.', '..',
    'a/NUL.txt', 'b/cOm9', 'c/LPT².bin', 'nul .json', 'CONIN$', 'a.', 'b ', 'c/<x>', 'd\0e',
    '', '不'.repeat(86), '\ud800', 'a\n'
  ]) {
    assert.equal(isMaterialPath(path), false, path)
    assert.throws(() => readSource(source, path), /相对路径/)
  }
  assert.throws(() => readSource('relative', 'x'), /绝对路径/)
  assert.throws(() => readSource(source, 'missing'), { message: '读取材料失败（ENOENT）' })
  for (const key of ['../x', 'a\\b', '-not', 'x'.repeat(33), 'x.bin']) {
    assert.throws(() => box.publishAsset('a', key, Buffer.alloc(0)))
    assert.throws(() => box.readAsset('a', key))
  }
  assert.throws(() => assetName('NUL', 'x'))
  assert.throws(() => assetName('../x', 'x'))
  assert.deepEqual(fs.readdirSync(box.folder), [])
})

test('拒绝根目录、子目录及文件链接，多链接原件也不能读取或重放', t => {
  const { root, source, box } = fixture(t)
  const target = join(root, 'outside')
  fs.mkdirSync(target)
  const file = join(target, 'x')
  const bytes = Buffer.from('private')
  fs.writeFileSync(file, bytes)
  const alias = join(source, 'alias')
  fs.symlinkSync(target, alias, directoryLink)
  assert.throws(() => readSource(alias, 'x'), /实际目录/)
  assert.throws(() => readSource(source, 'alias/x'), /实际目录/)
  if (!windows) {
    fs.symlinkSync(file, join(source, 'soft'))
    assert.throws(() => readSource(source, 'soft'), /普通文件/)
  }
  fs.linkSync(file, join(source, 'hard'))
  fs.linkSync(file, join(box.folder, assetName('A', 'x')))
  assert.throws(() => readSource(source, 'hard'), /普通文件/)
  assert.throws(() => box.readAsset('A', 'x'), /普通文件/)
  assert.throws(() => box.publishAsset('A', 'x', bytes), /普通文件/)
  assert.deepEqual(fs.readFileSync(file), bytes)
})

test('读取期间更新或换掉材料时不返回旧字节', t => {
  const { source } = fixture(t)
  const path = join(source, 'x')
  fs.writeFileSync(path, 'old')
  const read = fs.readSync
  t.mock.method(fs, 'readSync', (...args: unknown[]) => {
    const count = Reflect.apply(read, fs, args)
    fs.appendFileSync(path, 'new')
    return count
  }, { times: 1 })
  assert.throws(() => readSource(source, 'x'), /发生变化/)
  assert.equal(readSource(source, 'x').toString(), 'oldnew')
})

test('8 MiB 上限适用于来源、发布和回读，空文件也可保留', t => {
  const { source, box } = fixture(t)
  const path = join(source, 'big')
  const data = Buffer.alloc(8 * 1024 * 1024, 255)
  assert.equal(data.length, maxAssetBytes)
  fs.writeFileSync(path, data)
  box.publishAsset('A', 'big', readSource(source, 'big'))
  assert.deepEqual(box.readAsset('A', 'big'), data)
  fs.appendFileSync(path, 'x')
  fs.appendFileSync(join(box.folder, assetName('A', 'big')), 'x')
  assert.throws(() => readSource(source, 'big'), /8 MiB/)
  assert.throws(() => box.publishAsset('A', 'other', Buffer.alloc(data.length + 1)), /8 MiB/)
  assert.throws(() => box.readAsset('A', 'big'), /8 MiB/)
  box.publishAsset('A', 'empty', Buffer.alloc(0))
  assert.equal(box.readAsset('A', 'empty').length, 0)
})
