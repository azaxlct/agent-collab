import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { execaNode } from 'execa'
import { bundle, inputSchema, manifest, packDraft, readExpectation, readRequest } from '../server/pack.ts'

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const text = { from: 'dot', title: '核对文本', body: '比较两段材料' }
const input = { key: 'A', phase: 'input', version: 'v.1', source: 'dot' }
const sealed = { ...input, key: 'B', phase: 'actual', state: 'missing' }
const bytes = Buffer.from([0, 0x80, 0xff, 0x0d, 0x0a])
const local = { ...input, path: '子目录/带 空格.bin', sha256: hash(bytes) }

function fixture(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'collab-pack-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const home = join(temp, 'home')
  const exchange = join(temp, 'custom')
  const root = join(temp, 'custom-input')
  const workspace = { home, exchange }
  for (const name of [join(home, 'private'), exchange, join(root, '子目录')]) mkdirSync(name, { recursive: true })
  writeFileSync(join(root, local.path), bytes)
  const file = join(temp, 'request.json')
  const write = (data: object) => writeFileSync(file, JSON.stringify(data))
  return { temp, root, workspace, options: { root, workspace }, write, file }
}

test('离线导出四种 JSON Schema，未指定时也覆盖旧单，不创建工作区', async t => {
  const { temp } = fixture(t)
  const home = join(temp, 'offline')
  const { stdout } = await execaNode('bin/agent-collab.mjs', ['assist', 'schema'], {
    env: { COLLAB_HOME: home, COLLAB_OPEN: '0', COLLAB_BARK_REPO: undefined, COLLAB_BLOCKED_AFTER: undefined }
  })
  const schema = JSON.parse(stdout)
  assert.equal(existsSync(home), false)
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema')
  assert.deepEqual(schema.anyOf.map((s: { required: string[] }) => s.required),
    [['from', 'title', 'body'], ['from', 'title', 'body', 'materials']])
  assert.deepEqual(inputSchema('expect').required, ['expectation', 'basis'])
  assert.deepEqual(inputSchema('supply').required, ['files'])
  assert.equal(inputSchema('pack').additionalProperties, false)
  assert.doesNotMatch(stdout, /"data"|private|materialHash/)
  assert.throws(() => inputSchema('constructor'), /类型/)
})

test('材料按原始字节核对并组装，清单和补件不向服务传递本机路径', t => {
  const { file, options, write } = fixture(t)
  const attached = { ...input, sha256: local.sha256, data: bytes.toString('base64') }
  write({ ...text, materials: { independent: true, files: [local, sealed] } })
  const packed = bundle('sample', file, options)
  assert.deepEqual(packed, {
    op: 'pack', id: 'sample', ...text, materials: { independent: true, files: [attached, sealed] }
  })
  write({ files: [{ ...local, key: sealed.key, phase: sealed.phase }] })
  assert.deepEqual(bundle('sample', file, options, 6), {
    op: 'supply', id: 'sample', version: 6, files: [{ ...attached, key: sealed.key, phase: sealed.phase }]
  })
  write({ files: [{ ...local, sha256: '0'.repeat(64) }] })
  assert.throws(() => bundle('sample', file, options, 6), /摘要不符/)
})

test('同一文件不得跨阶段交付，兼容大小写与 Unicode 规范等价的名称', t => {
  const { root, options, write, file } = fixture(t)
  const path = 'Café.bin'
  writeFileSync(join(root, path), bytes)
  for (const alias of [path, path.toLowerCase(), path.normalize('NFD')]) {
    // On a case-sensitive volume both names can exist, yet collide when copied.
    if (!existsSync(join(root, alias))) writeFileSync(join(root, alias), bytes)
    const files = [{ ...local, path }, { ...local, key: 'B', phase: 'actual', path: alias }]
    write({ ...text, materials: { independent: true, files } })
    assert.throws(() => bundle('sample', file, options), /同一来源文件/)
  }
})

test('只读明确授权的文件，拒绝未指定目录及与实际共享区或私有目录重叠', t => {
  const { temp, file, workspace, options, write } = fixture(t)
  write({ ...text, materials: { independent: false, files: [local] } })
  assert.throws(() => bundle('one', file, { workspace }), /--root/)
  for (const root of [workspace.exchange, join(workspace.home, 'private'), workspace.home, temp])
    assert.throws(() => bundle('one', file, { ...options, root }), /重叠/)
  const secret = { expectation: '相同', basis: '逐字比对' }
  write(secret)
  assert.deepEqual(readExpectation(file, options), secret)
  const path = join(workspace.exchange, 'secret.json')
  writeFileSync(path, JSON.stringify(secret))
  assert.throws(() => readExpectation(path, options), /移到/)
  for (const bad of [{ basis: ' ' }, { expectation: 'a'.repeat(4001) }, { actor: 'dot' }]) {
    write({ ...secret, ...bad })
    assert.throws(() => readExpectation(file, options), /expectation/)
  }
})

test('拒绝嵌套重复键、无效阶段、越界路径、同名材料、内嵌数据与伪造补件', t => {
  const { file } = fixture(t)
  writeFileSync(file, '{"files":[{"path":"x","p\\u0061th":"x"}]}')
  assert.throws(() => readRequest(file), /重复/)
  const valid = (files: object[], independent = false) =>
    packDraft.safeParse({ ...text, materials: { files, independent } }).success
  assert.equal(valid([local]), true)
  assert.equal(valid([local], true), false)
  assert.equal(valid([local, sealed]), false)
  assert.equal(valid([sealed], true), false)
  assert.equal(valid([local, sealed], true), true)
  assert.equal(valid([local, { ...sealed, key: 'a' }], true), false)
  assert.equal(valid(Array.from({ length: 17 }, (_, i) => ({ ...local, key: String(i) }))), false)
  for (const bad of [{ data: 'AA==' }, { path: '../outside' }, { key: 'x'.repeat(33) },
    { sha256: 'A'.repeat(64) }, { path: 'C:\\file' }, { state: 'missing' }, { phase: 'other' }])
    assert.equal(valid([{ ...local, ...bad }]), false)
  assert.equal(manifest.safeParse({ files: [sealed] }).success, false)
  assert.equal(manifest.safeParse({ files: [local], action: 'release' }).success, false)
})

test('单个材料在限额内时仍须检查整批字节数', t => {
  const { file, root, options, write } = fixture(t)
  const part = Buffer.alloc(6 * 1024 * 1024)
  writeFileSync(join(root, local.path), part)
  const sha256 = hash(part)
  write({ files: ['A', 'B', 'C'].map(key => ({ ...local, sha256, key })) })
  assert.throws(() => bundle('sample', file, options, 3), /16 MiB/)
})
