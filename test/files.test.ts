import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Exchange } from '../server/files.ts'

const windows = process.platform === 'win32'
const directoryLink = windows ? 'junction' : 'dir'

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), 'exchange-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const folder = join(root, 'project', 'shared')
  const box = new Exchange(folder)
  return { root, folder, box, path: (name: string) => join(folder, name) }
}

test('保留每个字节、文件权限和原有版本，重复发布不改写同名原件', (t) => {
  const { folder, box, path } = fixture(t)
  const name = 'Case_1-a.task.json'
  const text = '\uFEFF中文🎯\0尾\r\n'
  box.publish(name, text)
  const before = fs.statSync(path(name), { bigint: true })
  assert.equal(before.nlink, 1n)
  // Windows 目录访问由 ACL 控制，stat 的 POSIX 权限位不表示 ACL。
  if (!windows) {
    assert.equal(before.mode & 0o077n, 0n)
    assert.equal(fs.statSync(folder).mode & 0o077, 0)
  }
  assert.deepEqual(fs.readFileSync(path(name)), Buffer.from(text))
  assert.equal(box.read(name), text)
  const flush = t.mock.method(fs, 'fsyncSync')
  new Exchange(folder).publish(name, text)
  assert.throws(() => box.publish(name, text.trim()), /保留原件/)
  assert.equal(flush.mock.callCount(), 0)
  const after = fs.statSync(path(name), { bigint: true })
  assert.equal(after.ino, before.ino)
  assert.equal(after.mtimeNs, before.mtimeNs)
  assert.equal(box.read(name), text)
  assert.deepEqual(fs.readdirSync(folder), [name])
})

test('只列顶层四个后缀，异常编号可被发现但无法读写', (t) => {
  const { box, path } = fixture(t)
  const names = ['a.task.json', 'a.input.json', 'a.receipt.json', 'a.result.json']
  for (const name of names) box.publish(name, '')
  fs.mkdirSync(path('child'))
  for (const name of [
    'child/b.task.json',
    '.write.tmp',
    'a.task.json.part',
    'other.json',
    '-x.task.json'
  ]) {
    fs.writeFileSync(path(name), 'old')
  }
  assert.deepEqual(box.list(), [...names, '-x.task.json'].sort())
  assert.equal(box.read(names[0]), '')
  const valid = 'Z'.repeat(64) + '.task.json'
  box.publish(valid, 'ok')
  assert.equal(box.read(valid), 'ok')
  for (const name of [
    '../a.task.json',
    path('a.task.json'),
    'child/b.task.json',
    'a\\b.task.json',
    'a\0.task.json',
    'a.task.json\n',
    '.input.json',
    'a.b.task.json',
    '-x.task.json',
    '_x.task.json',
    'a.TASK.json',
    'other.json',
    'z' + valid
  ]) {
    assert.throws(() => box.publish(name, 'data'), /文件名/)
    assert.throws(() => box.read(name), /文件名/)
  }
  assert.equal(fs.readFileSync(path('-x.task.json'), 'utf8'), 'old')
})

test('允许系统父目录链接，拒绝链接根目录、非目录和运行时替换的共享目录', (t) => {
  const { root, folder, box } = fixture(t)
  const alias = join(root, 'alias')
  fs.symlinkSync(join(root, 'project'), alias, directoryLink)
  assert.throws(() => new Exchange('relative'), /绝对路径/)
  assert.throws(() => new Exchange(alias + '/'), /实际目录/)
  const viaAlias = new Exchange(join(alias, 'shared'))
  viaAlias.publish('a.input.json', 'old')
  assert.equal(box.read('a.input.json'), 'old')
  assert.throws(() => new Exchange(join(folder, 'a.input.json')), /实际目录/)
  const original = join(root, 'before')
  fs.renameSync(folder, original)
  fs.mkdirSync(folder)
  for (const current of [box, viaAlias]) {
    assert.throws(() => current.list(), /目录已被替换/)
    assert.throws(() => current.read('a.input.json'), /目录已被替换/)
    assert.throws(() => current.publish('a.input.json', 'new'), /目录已被替换/)
  }
  assert.deepEqual(fs.readdirSync(folder), [])
  assert.equal(fs.readFileSync(join(original, 'a.input.json'), 'utf8'), 'old')
  fs.rmdirSync(folder)
  fs.symlinkSync(original, folder, directoryLink)
  assert.throws(() => box.read('a.input.json'), /目录已被替换/)
})

test('不跟随文件链接、不把目录当成数据，也不可借相同内容发布', (t) => {
  const { root, box, path } = fixture(t)
  const external = join(root, 'outside')
  fs.writeFileSync(external, 'same')
  if (windows) {
    const directory = join(root, 'outside-directory')
    fs.mkdirSync(directory)
    fs.symlinkSync(directory, path('a.input.json'), 'junction')
  } else fs.symlinkSync(external, path('a.input.json'))
  fs.linkSync(external, path('b.task.json'))
  fs.mkdirSync(path('c.result.json'))
  for (const name of ['a.input.json', 'b.task.json', 'c.result.json']) {
    assert.throws(() => box.read(name), /普通文件/)
    assert.throws(() => box.publish(name, 'same'), /普通文件/)
  }
  assert.equal(fs.readFileSync(external, 'utf8'), 'same')
  assert.equal(fs.readdirSync(box.folder).length, 3)
})

test('按字节限制 128 KiB，拒绝损坏的 UTF-8 或未配对代理项', (t) => {
  const { box, path } = fixture(t)
  const exact = '🎯'.repeat(32 * 1024)
  box.publish('a.input.json', exact)
  assert.equal(box.read('a.input.json'), exact)
  assert.throws(() => box.publish('b.input.json', exact + '1'), /128 KiB/)
  assert.throws(() => box.publish('c.input.json', '\ud800'), /Unicode/)
  fs.writeFileSync(path('d.input.json'), exact + '1')
  fs.writeFileSync(path('e.input.json'), Buffer.from([0xc0, 0x80]))
  assert.throws(() => box.read('d.input.json'), /128 KiB/)
  assert.throws(() => box.read('e.input.json'), /UTF-8/)
  assert.deepEqual(box.list(), ['a.input.json', 'd.input.json', 'e.input.json'])
})

test('读取停在中途时文件被替换，不能返回旧描述符的数据', (t) => {
  const { box, path } = fixture(t)
  const name = 'change.result.json'
  box.publish(name, 'old')
  const nativeRead = fs.readSync
  t.mock.method(
    fs,
    'readSync',
    (...args: unknown[]) => {
      const size = Reflect.apply(nativeRead, fs, args)
      fs.renameSync(path(name), path('old.tmp'))
      fs.writeFileSync(path(name), 'new')
      return size
    },
    { times: 1 }
  )
  assert.throws(() => box.read(name), /发生变化/)
  assert.equal(box.read(name), 'new')
})

test('另一写入者在发布前抢先创建目标时，保留先到内容且清理临时文件', (t) => {
  const { box, path, folder } = fixture(t)
  const name = 'race.receipt.json'
  const link = fs.linkSync
  t.mock.method(
    fs,
    'linkSync',
    (tmp: string, target: string) => {
      assert.equal(fs.readFileSync(tmp, 'utf8'), 'second')
      if (!windows) assert.equal(fs.statSync(tmp).mode & 0o077, 0)
      fs.writeFileSync(target, 'first', { flag: 'wx' })
      link(tmp, target)
    },
    { times: 1 }
  )
  assert.throws(() => box.publish(name, 'second'), /保留原件/)
  assert.equal(box.read(name), 'first')
  assert.deepEqual(fs.readdirSync(folder), [name])
})

test('临时文件同步失败后清理现场，不暴露私人路径，允许稍后再发', (t) => {
  const { box, folder } = fixture(t)
  const name = 'retry.result.json'
  t.mock.method(
    fs,
    'fsyncSync',
    () => {
      throw Object.assign(new Error(folder), { code: 'ENOSPC' })
    },
    { times: 1 }
  )
  assert.throws(() => box.publish(name, 'retry'), { message: '发布共享文件失败（ENOSPC）' })
  assert.deepEqual(fs.readdirSync(folder), [])
  box.publish(name, 'retry')
  assert.equal(box.read(name), 'retry')
})
