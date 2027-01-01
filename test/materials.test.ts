import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { attention } from '../shared/attention.ts'
import { Queue } from '../server/queue.ts'
import { instructions } from '../server/materials.ts'
import { hash } from '../server/protocol.ts'
import { report } from '../server/report.ts'
import { Reminders } from '../server/reminders.ts'

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const upload = (key: string, phase: 'input' | 'actual', bytes: Buffer) => ({
  key, phase, version: 'v1', source: 'dot', sha256: digest(bytes), data: bytes.toString('base64')
})
const question = upload('question', 'input', Buffer.from([0x00, 0xff, 0x7f]))
const answer = upload('hiddenKey', 'actual', Buffer.from('未公开材料'))
const reserve = { key: 'other', phase: 'actual', source: 'dot', version: 'v1', state: 'missing' }
const extra = upload('other', 'actual', Buffer.from('补交文件'))
const task = { op: 'pack', from: 'dot', id: 'a', title: '核对', body: '请独立比对',
  context: { projectId: 'p1', externalId: 'ex1', attemptId: 'run1', round: 1, maxRounds: 2, materialVersion: 'v1' },
  materials: { independent: true, files: [question, answer, reserve] } }

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'collab-package-'))
  let queue = new Queue(root)
  t.after(() => { queue.close(); rmSync(root, { recursive: true, force: true }) })
  const board = () => queue.board(true)
  const current = () => board().tasks.find(v => v.id === 'a')!
  const file = (name: string) => join(root, 'exchange', 'a.' + name)
  const issue = (data: object) => queue.command(data, true)
  const action = (action: string, text?: string) =>
    issue({ op: 'action', action, text, id: 'a', version: current().version })
  const material = (action: string, data: object = {}) =>
    issue({ op: 'material', action, id: 'a', version: current().version, ...data })
  const read = (key: string) => material('read', {
    key, actor: 'muse', text: digest(readFileSync(file('asset-' + key + '.bin')))
  })
  const supply = (...files: object[]) => issue({ op: 'supply', id: 'a', version: current().version, files })
  return {
    root, current, board, file, issue, action, material, supply, read, exchange: queue.exchange,
    trace(notes = false) {
      const result = report({ ...board(), diagnostics: queue.diagnostics() }, 'find', '', {
        projectId: 'p1', externalId: 'ex1', attemptId: 'run1', trace: true, notes
      })
      assert.ok('current' in result)
      return result
    },
    scan: () => queue.scan(),
    restart() { queue.close(); queue = new Queue(root); queue.scan() }
  }
}

test('独立复核先验读再锁定，跨小时暂停与重启保留原单，补件、比对和签收绑定同版材料', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 2_000_000 })
  const f = fixture(t)
  const { issue, action, current, file, board, restart, scan, material, read, supply } = f
  const notifications: unknown[] = []
  const open = () => new Reminders(f.root, { seconds: 180, repo: 'test/local' }, async (_, message) => {
    notifications.push(message)
    return undefined
  })
  let reminders = open()
  t.after(() => reminders.close())
  issue(task)
  const initial = board()
  issue(task)
  assert.deepEqual(board(), initial)
  assert.throws(() => issue({ ...task, materials: { independent: true, files: [question, extra] } }))
  assert.deepEqual(readdirSync(board().folder).sort(), ['a.asset-question.bin', 'a.input.json', 'a.inputs.json'])
  action('prepare')
  action('sent')
  assert.throws(() => material('release', { text: '提前' }))
  assert.throws(() => material('expect', { actor: 'muse', expectation: '先猜', basis: '未读' }))
  assert.throws(() => supply(extra))
  assert.throws(() => action('complete', '先交付'))
  const oldVersion = current().version
  const held = { actor: 'muse', key: 'question' }
  const noLeak = () => {
    const views = JSON.stringify([board(), f.trace(true), report(board(), 'history', 'a', { notes: true }),
      report(board(), 'inbox', '', {}), report(board(), 'export', 'a', { format: 'markdown' })])
    for (const secret of [answer.key, answer.data, answer.sha256, '未公开材料', reserve.key])
      assert.ok(!views.includes(secret))
    assert.equal(existsSync(file('actual.json')), false)
  }
  noLeak()
  assert.ok(!JSON.stringify(board()).includes(question.sha256))
  assert.throws(() => material('read', { ...held, actor: 'dot', text: question.sha256 }))
  assert.throws(() => material('read', { ...held, text: answer.sha256 }))
  assert.equal(current().version, oldVersion)
  material('unreadable', { ...held, text: '仅本机可见的原因' })
  assert.throws(() => action('reset', '未发'))
  read('question')
  assert.throws(() => material('read', { ...held, text: question.sha256, version: oldVersion }))
  const expectation = { actor: 'muse', expectation: '独立结论', basis: '私有依据' }
  material('expect', expectation)
  reminders.update(board())
  assert.deepEqual(notifications, [{ kind: 'review', source: 'workspace' }])
  const locked = current().materials!.expected
  assert.throws(() => material('expect', { ...expectation, expectation: '更改预期' }))
  action('hold', '中途占用')
  reminders.update(board())
  t.mock.timers.tick(3_601_000)
  reminders.update(board())
  reminders.close()
  restart()
  reminders = open()
  reminders.update(board())
  const step = attention(board(), current(), Date.now())
  assert.equal(Date.now() - step.since, 3_601_000)
  assert.equal(step.needed, true)
  assert.equal(current().status, 'held')
  const heldTrace = f.trace()
  assert.equal(heldTrace.current?.blockedMs, 3_601_000)
  assert.equal(heldTrace.matches[0].holds[0].outcome, 'held')
  assert.equal(heldTrace.matches[0].holds[0].phase, 'sent')
  assert.throws(() => material('release', { text: '暂停中' }))
  assert.throws(() => action('resume-unstarted', '未执行'))
  noLeak()
  action('resume')
  reminders.update(board())
  assert.deepEqual(notifications, [{ kind: 'review', source: 'workspace' }, { kind: 'blocked', source: 'workspace' }])
  assert.deepEqual(current().materials!.expected, locked)
  material('release', { text: '本机授权' })
  assert.equal(current().materials!.files.length, 3)
  assert.equal(existsSync(file('actual.json')), false)
  assert.throws(() => material('release', { text: '重复' }))
  assert.throws(() => read(answer.key))
  assert.throws(() => supply({ ...extra, version: 'v2' }))
  assert.throws(() => supply(extra, answer))
  const errors = f.trace().matches[0].diagnostics
  assert.ok(errors.some(e => e.code === 'version-mismatch' && e.key === 'other'))
  assert.ok(errors.some(e => e.code === 'already-recorded' && e.operation === 'release'))
  assert.ok(errors.some(e => e.code === 'already-delivered' && e.key === answer.key))
  assert.equal(f.trace().current?.blocker, 'missing-files')
  assert.equal(existsSync(file('asset-other.bin')), false)
  supply(extra)
  assert.ok(existsSync(file('actual.json')))
  assert.throws(() => supply(extra))
  read(answer.key)
  const result = { inputHash: current().inputHash, result: '结果有差异' }
  writeFileSync(file('result.json'), JSON.stringify({ ...result, materialHash: '0'.repeat(64) }))
  scan()
  assert.equal(current().result, null)
  assert.throws(() => read('other'))
  rmSync(file('result.json'))
  read('other')
  const materialHash = current().materials!.materialHash!
  assert.equal(materialHash.length, 64)
  assert.ok(instructions(current()).includes(materialHash))
  assert.equal(current().history.filter(e => e.message.includes('确认已发送')).length, 1)
  writeFileSync(file('result.json'), JSON.stringify({ ...result, materialHash: answer.sha256 }))
  scan()
  assert.equal(current().resultHash, null)
  rmSync(file('result.json'))
  writeFileSync(file('result.json'), JSON.stringify({ ...result, materialHash }))
  scan()
  assert.equal(current().status, 'receipt')
  const resultHash = hash({ id: 'a', inputHash: result.inputHash, materialHash, result: result.result })
  assert.equal(current().resultHash, resultHash)
  action('hold', '核对差异')
  writeFileSync(file('receipt.json'), JSON.stringify({ resultHash, decision: 'accept', reason: '已收到差异' }))
  restart()
  assert.equal(current().heldDecision?.decision, 'accept')
  assert.equal(current().status, 'held')
  action('resume')
  restart()
  assert.equal(current().status, 'accepted')
  assert.deepEqual(board().problems, [])
  assert.deepEqual(current().materials!.expected, locked)
  assert.equal(attention(board(), current(), Date.now()).needed, false)
  const final = f.trace()
  assert.equal(final.current?.blockedMs, null)
  assert.equal(final.current?.owner, null)
  assert.equal(final.matches[0].holds[0].outcome, 'resume')
  assert.equal(final.matches[0].holds[0].durationMs, 3_601_000)
  assert.doesNotMatch(JSON.stringify(final), /中途占用|独立结论|私有依据|本机授权|结果有差异|已收到差异/)
  for (const format of ['markdown', 'json'] as const) {
    const out = JSON.stringify(report(board(), 'export', 'a', { format }))
    assert.doesNotMatch(out, /独立结论|私有依据|本机授权|仅本机可见|结果有差异/)
    assert.ok(out.includes(materialHash) && out.includes(extra.sha256))
    assert.ok(JSON.stringify(report(board(), 'export', 'a', { format, notes: true })).includes('私有依据'))
  }
})

test('普通单仅补交约定的缺件，文件被换或丢失后不得重发，显式恢复保留摘要和历史', t => {
  const { issue, current, action, material, scan, board, file, restart, read, supply } = fixture(t)
  const pending = { ...reserve, phase: 'input', state: 'collected' }
  issue({ ...task, materials: { independent: false, files: [question, pending] } })
  assert.throws(() => action('prepare'))
  assert.throws(() => supply({ ...extra, phase: 'input', source: 'muse' }))
  supply({ ...extra, phase: 'input' })
  action('prepare')
  action('sent')
  assert.equal(attention(board(), current(), Date.now()).last, '已确认发送')
  read('question')
  read('other')
  const before = current().materials!.materialHash
  assert.ok(before)
  const path = file('asset-question.bin')
  writeFileSync(path, '更改')
  assert.throws(() => action('complete', '错误交付'))
  assert.throws(() => material('restore-file', { key: 'question' }))
  assert.equal(readFileSync(path, 'utf8'), '更改')
  rmSync(path)
  restart()
  assert.equal(existsSync(path), false)
  assert.ok(board().problems.some(p => p.file.endsWith('.bin')))
  material('restore-file', { key: 'question' })
  assert.equal(digest(readFileSync(path)), question.sha256)
  rmSync(file('inputs.json'))
  scan()
  material('restore-file', { key: 'question' })
  assert.deepEqual(board().problems, [])
  assert.equal(current().materials!.materialHash, before)
  action('complete', '原件恢复')
  action('accept', '比对通过')
  const context = { ...task.context, round: 2, kind: 'review', parentId: 'a', parentResultHash: current().resultHash }
  const next = { op: 'create-linked', id: 'b', from: 'muse', body: '复核', title: '下一轮', context }
  rmSync(path)
  assert.throws(() => issue(next))
  material('restore-file', { key: 'question' })
  assert.equal(attention(board(), current(), Date.now()).last, '已签收')
  issue(next)
  assert.equal(board().tasks.length, 2)
})

test('退补后按原版本恢复丢失文件，不重置退补起点，下一轮建单不等于交付', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const f = fixture(t)
  f.issue({ ...task, materials: { independent: false, files: [question] } })
  f.action('prepare')
  f.action('sent')
  f.read('question')
  f.action('complete', '第一份')
  f.action('request-supplement', 'private-退补说明')
  t.mock.timers.tick(120_000)
  rmSync(f.file('asset-question.bin'))
  f.scan()
  f.material('restore-file', { key: 'question' })
  f.restart()
  t.mock.timers.tick(60_000)
  const trace = f.trace()
  assert.equal(trace.current?.blocker, 'supplement-requested')
  assert.equal(trace.current?.blockedMs, 180_000)
  assert.equal(trace.matches[0].supplement?.outcome, 'waiting')
  assert.doesNotMatch(JSON.stringify(trace), /private-/)
  const context = { ...task.context, round: 2, kind: 'supplement', materialVersion: 'v2',
    parentId: 'a', parentResultHash: f.current().resultHash }
  f.issue({ op: 'pack', id: 'b', from: 'dot', body: '补齐', title: '再核', context,
    materials: { independent: false, files: [question] } })
  t.mock.timers.tick(60_000)
  const follow = f.trace()
  assert.equal(follow.matches[0].supplement?.outcome, 'round-created')
  assert.equal(follow.matches[0].supplement?.durationMs, 180_000)
  assert.equal(follow.current?.status, 'pending')
  assert.equal(follow.current?.waitingMs, 60_000)
  f.issue({ op: 'action', id: 'b', action: 'prepare', version: 1 })
  const prompt = f.board().tasks.find(t => t.id === 'b')!.prompt
  assert.match(prompt, /前提.*排除条件.*停止/)
  assert.doesNotMatch(prompt, /private-|parentExpectedHash|a\.input\.json/)
})

test('批量写入中断后按文件确认，暂停或撤回不发布，已公布后删除的文件须人工恢复', t => {
  const f = fixture(t)
  const original = f.exchange.publishAsset.bind(f.exchange)
  let fail = true
  f.exchange.publishAsset = (id, key, bytes) => {
    if (fail && key === 'other') throw new Error('模拟中断')
    original(id, key, bytes)
  }
  f.issue({ ...task, materials: { independent: false, files: [question, { ...extra, phase: 'input' }] } })
  assert.ok(f.board().problems.length > 0)
  const first = f.file('asset-question.bin')
  const second = f.file('asset-other.bin')
  assert.ok(existsSync(first))
  fail = false
  f.action('hold', '核对')
  f.restart()
  assert.equal(existsSync(second), false)
  f.action('cancel')
  rmSync(first)
  f.restart()
  assert.equal(existsSync(first), false)
  assert.equal(existsSync(second), false)
  assert.equal(existsSync(f.file('inputs.json')), false)
  assert.ok(f.board().problems.some(p => p.file.endsWith('question.bin')))
})

test('部分发布重启只续未完成项，恢复前后追溯指向同一文件，查询对工作区无副作用', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const f = fixture(t)
  const publish = f.exchange.publishAsset.bind(f.exchange)
  f.exchange.publishAsset = (id, key, bytes) => {
    if (key === 'other') throw new Error('不可导出路径 /tmp/private/token')
    publish(id, key, bytes)
  }
  f.issue({ ...task, materials: { independent: false, files: [question, { ...extra, phase: 'input' }] } })
  const blocked = f.trace()
  assert.equal(blocked.current?.blocker, 'publication-interrupted')
  assert.equal(blocked.matches[0].diagnostics[0].key, 'other')
  assert.equal(blocked.matches[0].diagnostics[0].outcome, 'unresolved')
  assert.doesNotMatch(JSON.stringify(blocked), /tmp|private|token|未公开材料|asset-question|\.bin/)
  const initial = f.board()
  const original = readFileSync(f.file('asset-question.bin'))
  f.trace()
  assert.deepEqual(f.board(), initial)
  assert.equal(existsSync(f.file('asset-other.bin')), false)
  t.mock.timers.tick(3600_000)
  f.restart()
  assert.deepEqual(f.board().problems, [])
  assert.deepEqual(original, readFileSync(f.file('asset-question.bin')))
  assert.equal(digest(readFileSync(f.file('asset-other.bin'))), extra.sha256)
  const current = f.trace()
  assert.equal(current.current?.blocker, null)
  assert.equal(current.matches[0].diagnostics[0].durationMs, 3600_000)
  assert.equal(current.matches[0].diagnostics[0].outcome, 'verified')
  assert.equal(current.revision, blocked.revision)
  assert.equal(f.current().status, 'pending')
  assert.equal(f.current().version, 1)
})


test('原单追溯分开计算暂停和补记审核，文本单在写时长未知，文件异常切换不推断恢复', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const f = fixture(t)
  const { id, from, title, body, context } = task
  f.issue({ op: 'create', id, from, title, body, context })
  f.action('prepare')
  f.action('sent')
  f.action('hold', 'private-草稿')
  t.mock.timers.tick(300_000)
  f.action('approval', 'muse')
  t.mock.timers.tick(5_000)
  f.restart()
  const held = f.trace()
  assert.equal(held.current?.blocker, 'approval')
  assert.equal(held.current?.blockedMs, 5_000)
  const [pause] = held.matches[0].holds
  assert.equal(pause.durationMs, 305_000)
  assert.equal(pause.approvalAt, 1_300_000)
  assert.equal(pause.source, 'muse')
  assert.doesNotMatch(JSON.stringify(held), /private-/)
  f.action('resume')
  writeFileSync(f.file('result.part'), 'private-临时内容')
  f.scan()
  assert.equal(f.trace().current?.blocker, 'write-in-progress')
  assert.equal(f.trace().current?.blockedMs, null)
  rmSync(f.file('result.part'))
  writeFileSync(f.file('result.json'), 'private-错结果')
  f.scan()
  t.mock.timers.tick(60_000)
  rmSync(f.file('result.json'))
  writeFileSync(f.file('receipt.json'), 'private-错回执')
  f.scan()
  t.mock.timers.tick(5_000)
  const changed = f.trace()
  assert.equal(changed.current?.blocker, 'receipt-conflict')
  assert.equal(changed.current?.blockedMs, 5_000)
  const [prior, ongoing] = changed.matches[0].diagnostics
  assert.equal(prior.code, 'result-conflict')
  assert.equal(prior.outcome, 'superseded')
  assert.equal(prior.durationMs, null)
  assert.equal(ongoing.outcome, 'unresolved')
  assert.doesNotMatch(JSON.stringify(changed), /private-/)
})

test('诊断只记录实际拒绝原因，当前无法读取的多件按最早反馈计时', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const f = fixture(t)
  f.issue({ ...task, materials: { independent: false, files: [question, { ...extra, phase: 'input' }] } })
  f.action('prepare')
  f.action('sent')
  writeFileSync(f.file('result.part'), '')
  const wrong = () => f.material('read', { key: 'question', actor: 'muse', text: '0'.repeat(64) })
  assert.throws(wrong)
  assert.equal(f.trace().matches[0].diagnostics.at(-1)?.code, 'write-in-progress')
  rmSync(f.file('result.part'))
  assert.throws(wrong)
  assert.throws(wrong)
  const last = f.trace().matches[0].diagnostics.at(-1)
  assert.equal(last?.code, 'digest-mismatch')
  assert.equal(last?.repeats, 1)
  f.material('unreadable', { key: 'other', actor: 'muse', text: '未能打开' })
  t.mock.timers.tick(360_000)
  f.material('unreadable', { key: 'question', actor: 'muse', text: '无法读取' })
  assert.equal(f.trace().current?.blockedMs, 360_000)
  f.read('other')
  assert.equal(f.trace().current?.blockedMs, 0)
  f.read('question')
  assert.equal(f.trace().current?.blockedMs, null)
})
