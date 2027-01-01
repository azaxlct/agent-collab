import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { checkParent, parseDraft } from '../server/context.ts'
import { followupContext } from '../shared/rounds.ts'
import { Conflict, Invalid } from '../server/protocol.ts'
import { Queue } from '../server/queue.ts'
import { report } from '../server/report.ts'

const draft = { from: 'dot', title: '文本核对', body: '列出不同之处' }
const first = {
  projectId: 'p.1', externalId: 'ref-2', attemptId: 'run_1', materialVersion: 'v1', round: 1, maxRounds: 3
}
const rejected = (error: unknown) => error instanceof Conflict || error instanceof Invalid

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'collab-rounds-'))
  let q = new Queue(root)
  t.after(() => {
    q.close()
    rmSync(root, { recursive: true, force: true })
  })
  const file = (name: string) => join(root, 'exchange', name)
  const board = () => q.board(true)
  const task = (id: string) => board().tasks.find(item => item.id === id)!
  const issue = (data: object) => q.command(data, true)
  const create = (id: string, context: object = first, from = 'dot') =>
    issue({ ...draft, op: 'create', id, from, context })
  const act = (id: string, action: string, text?: string, actor?: string) =>
    issue({ op: 'action', id, action, version: task(id).version, text, actor })
  const deliver = (id: string, result: string) => {
    writeFileSync(file(id + '.result.json'), JSON.stringify({ inputHash: task(id).inputHash, result }))
    q.scan()
    assert.equal(task(id).status, 'receipt')
  }
  return {
    board, task, file, issue, create, act, deliver,
    restart() {
      q.close()
      q = new Queue(root)
      q.scan()
    }
  }
}

test('嵌套关联字段不接受重复键，字段顺序变化后仍能按同号重试并复算摘要', (t) => {
  const { issue, task, board } = fixture(t)
  const raw = JSON.stringify({ ...draft, context: first })
  assert.throws(() => parseDraft(raw.replace('"round":1', '"round":2,"round":1')), Invalid)
  issue({ op: 'create-linked', id: 'one', ...parseDraft(raw) })
  const snapshot = board()
  const reversed = Object.fromEntries(Object.entries(first).reverse())
  issue({ op: 'create-linked', id: 'one', ...draft, context: reversed })
  assert.deepEqual(board(), snapshot)
  const input = { id: 'one', from: draft.from, to: 'muse', title: draft.title, body: draft.body, context: first }
  assert.equal(task('one').inputHash, createHash('sha256').update(JSON.stringify(input)).digest('hex'))
})

test('恢复后仍可区分直接审核、普通暂停与补记审核，默认导出不含自由文本', (t) => {
  const { create, act, board, restart } = fixture(t)
  create('one')
  act('one', 'approval', 'muse')
  act('one', 'resume')
  act('one', 'hold', 'Dot 需要本人审核')
  act('one', 'approval', 'codex')
  act('one', 'resume')
  restart()
  const data = report(board(), 'history', 'one', {})
  assert.ok('history' in data)
  assert.deepEqual(data.history.map(e => [e.action, e.source]), [
    ['create', undefined], ['hold', 'muse'], ['resume', undefined],
    ['hold', undefined], ['approval', 'codex'], ['resume', undefined]
  ])
  assert.doesNotMatch(JSON.stringify(data), /需要本人审核/)
})

test('旧文件保持逐字兼容，同号重试不改进度，外部关联按项目和尝试隔离', (t) => {
  const { board, task, file, issue, create, act, deliver, restart } = fixture(t)
  writeFileSync(file('old.task.json'), JSON.stringify(draft))
  issue({ op: 'scan' })
  const input = { id: 'old', from: 'dot', to: 'muse', title: draft.title, body: draft.body }
  const inputHash = createHash('sha256').update(JSON.stringify(input)).digest('hex')
  const original = JSON.stringify({ ...input, inputHash }, null, 2) + '\n'
  assert.equal(readFileSync(file('old.input.json'), 'utf8'), original)
  deliver('old', '原文相符')
  act('old', 'accept', '已复核')
  for (const patch of [
    { externalId: '../file' }, { attemptId: '' }, { maxRounds: 21 }, { round: 0 },
    { maxRounds: 1.5 }, { parentId: 'old' }, { round: 2 }, { extra: 'ignored' }
  ]) assert.throws(() => create('one', { ...first, ...patch }), rejected)
  create('one')
  act('one', 'hold', '等待')
  const snapshot = board()
  restart()
  create('one')
  assert.throws(() => create('one', { ...first, materialVersion: 'v2' }), rejected)
  assert.throws(() => create('other'), rejected)
  assert.deepEqual(board(), snapshot)
  assert.equal(existsSync(file('other.input.json')), false)
  assert.equal(readFileSync(file('old.input.json'), 'utf8'), original)
  assert.equal(task('old').activity?.receive, undefined)
  create('two', { ...first, attemptId: 'run_2' })
  create('three', { ...first, projectId: 'p.2' })
  assert.equal(board().tasks.length, 4)
})

test('收件、认领和开始处理须由接收角色依次登记，重启后不可按未发或未执行重投', (t) => {
  const { task, issue, create, act, restart } = fixture(t)
  create('one')
  const record = (step: string, actor = 'muse', text = '已核实') => act('one', step, text, actor)
  act('one', 'prepare')
  assert.throws(() => record('receive'), rejected)
  act('one', 'sent')
  const sent = task('one')
  assert.equal(sent.activity?.receive, undefined)
  assert.throws(() => record('claim'), rejected)
  assert.throws(() => record('receive', 'dot'), rejected)
  assert.throws(() => record('receive', 'muse', ' '), rejected)
  assert.deepEqual(task('one'), sent)
  record('receive')
  assert.throws(() => issue({ op: 'action', id: 'one', action: 'claim', version: sent.version,
    actor: 'muse', text: '旧窗口' }), rejected)
  assert.throws(() => record('receive'), rejected)
  assert.throws(() => record('begin'), rejected)
  assert.throws(() => act('one', 'reset', '退回待办'), rejected)
  act('one', 'hold', '等待本人')
  restart()
  assert.throws(() => record('claim'), rejected)
  assert.throws(() => act('one', 'resume-unstarted', '同号继续'), rejected)
  act('one', 'resume')
  record('claim')
  assert.throws(() => record('begin', 'dot'), rejected)
  record('begin')
  restart()
  for (const step of ['receive', 'claim', 'begin'] as const) {
    const event = task('one').activity?.[step]
    assert.ok(event)
    assert.equal(event.actor, 'muse')
    assert.equal(event.evidence, '已核实')
    assert.ok(event.at >= sent.updatedAt)
  }
  assert.equal(task('one').status, 'sent')
})

test('普通补正后的复核与连续退补只引用紧邻结果，不传递祖先的锁定预期', t => {
  const f = fixture(t)
  f.create('two')
  f.deliver('two', '补正结果')
  const context = { ...first, round: 2, materialVersion: 'v2', kind: 'supplement' as const,
    parentId: 'one', parentResultHash: 'a'.repeat(64), parentExpectedHash: 'b'.repeat(64) }
  for (const status of ['returned', 'accepted'] as const) {
    const parent = { ...f.task('two'), status, context }
    const next = followupContext(parent)!
    assert.equal(next.materialVersion, status === 'returned' ? '' : 'v2')
    if (status === 'returned') next.materialVersion = 'v3'
    assert.deepEqual(next, { ...first, materialVersion: status === 'returned' ? 'v3' : 'v2', round: 3,
      parentId: 'two', parentResultHash: parent.resultHash, kind: status === 'returned' ? 'supplement' : 'review' })
    const from = status === 'returned' ? 'dot' : 'muse'
    const checked = parseDraft(JSON.stringify({ ...draft, from, context: next }))
    checkParent(checked.context!, from, parent)
    assert.throws(() => checkParent({ ...next, parentExpectedHash: context.parentExpectedHash }, from, parent), rejected)
    assert.equal(parent.context.parentExpectedHash, 'b'.repeat(64))
  }
})

test('三轮串行交接保留首份交付、退补原因和补件，暂停重启后可反向复核，不能分叉或越限', (t) => {
  const { task, file, board, create, act, deliver, restart } = fixture(t)
  const handoff = (id: string, result: string) => {
    assert.equal(task(id).status, 'pending')
    act(id, 'prepare')
    const { prompt, context } = task(id)
    if (context?.kind === 'supplement') {
      assert.match(prompt, /前提.*排除条件.*停止/)
      assert.doesNotMatch(prompt, /补第二段|one\.input|parentExpectedHash/)
    } else assert.doesNotMatch(prompt, /补正/)
    act(id, 'sent')
    deliver(id, result)
  }
  create('one')
  handoff('one', '首份')
  const second = { ...first, round: 2, materialVersion: 'v2', kind: 'supplement',
    parentId: 'one', parentResultHash: task('one').resultHash }
  assert.throws(() => create('two', second), rejected)
  assert.throws(() => act('one', 'request-supplement', ' '), rejected)
  act('one', 'request-supplement', '补第二段')
  const returned = task('one')
  assert.equal(returned.status, 'returned')
  assert.equal(returned.reason, '补第二段')
  assert.equal(returned.result, '首份')
  assert.equal(existsSync(file('one.receipt.json')), false)
  assert.equal(board().tasks.length, 1)
  for (const change of [
    { kind: 'review' }, { round: 3 }, { maxRounds: 4 }, { materialVersion: 'v1' },
    { attemptId: 'other' }, { externalId: 'other' }, { projectId: 'other' },
    { parentId: 'absent' }, { parentResultHash: '0'.repeat(64) }
  ]) assert.throws(() => create('two', { ...second, ...change }), rejected)
  assert.throws(() => create('two', second, 'muse'), rejected)
  assert.equal(existsSync(file('two.input.json')), false)
  create('two', second)
  assert.equal(task('two').status, 'pending')
  act('two', 'hold', '稍后核对')
  restart()
  create('two', second)
  assert.throws(() => create('fork', second), rejected)
  assert.equal(task('two').status, 'held')
  act('two', 'resume')
  handoff('two', '补齐')
  act('two', 'accept', '第二段齐全')
  const third = { ...first, round: 3, materialVersion: 'v3', kind: 'review',
    parentId: 'two', parentResultHash: task('two').resultHash }
  create('three', third, 'muse')
  assert.equal(task('three').to, 'dot')
  handoff('three', '复核完成')
  assert.throws(() => act('three', 'request-supplement', '要求第四轮'), rejected)
  act('three', 'accept', '相符')
  assert.throws(() => create('four', { ...third, round: 4, maxRounds: 4, parentId: 'three',
    parentResultHash: task('three').resultHash }), rejected)
  restart()
  assert.deepEqual(task('one'), returned)
  assert.deepEqual(task('two').context, second)
  assert.deepEqual(task('three').context, third)
  assert.equal(task('three').status, 'accepted')
  assert.equal(board().tasks.length, 3)
  assert.deepEqual(board().problems, [])
})

test('暂停和同号临时件阻止退补，清除阻塞且未登记签收时可退补', (t) => {
  const { file, board, task, issue, create, act, deliver } = fixture(t)
  create('one')
  deliver('one', '首份')
  issue({ op: 'pause', paused: true, revision: board().revision })
  assert.throws(() => act('one', 'request-supplement', '补齐'), rejected)
  issue({ op: 'pause', paused: false, revision: board().revision })
  writeFileSync(file('one.receipt.part'), '')
  assert.throws(() => act('one', 'request-supplement', '补齐'), rejected)
  rmSync(file('one.receipt.part'))
  assert.equal(task('one').receiptDelivery, undefined)
  act('one', 'request-supplement', '补齐')
  assert.equal(task('one').status, 'returned')
})

test('签收请求一经登记即不能退补，尚未填写、尚未点击及确认发送都保留原结果', (t) => {
  const { task, issue, create, act, deliver, restart } = fixture(t)
  create('one')
  deliver('one', '首份')
  const check = (stage: string, input: string) =>
    issue({ op: 'assist', id: 'one', version: task('one').version, stage,
      facts: { target: 'dot', dedicated: true, loggedIn: true, idle: true, background: true,
        unchanged: true, input } })
  const blocked = (delivery: string) => {
    const before = task('one')
    assert.equal(before.status, 'receipt')
    assert.equal(before.receiptDelivery, delivery)
    assert.throws(() => act('one', 'request-supplement', '补齐'), /已经登记，即使尚未发送也不能退补/)
    assert.deepEqual(task('one'), before)
  }
  check('receipt-gate', 'empty')
  blocked('review')
  check('receipt-verify', 'matches')
  blocked('verified')
  act('one', 'receipt-sent')
  blocked('sent')
  restart()
  blocked('sent')
})

test('上轮写入中禁止续单，祖先原件冲突和迟到回执不能放行下一轮投递或改写退补', (t) => {
  const { task, file, board, issue, create, act, deliver } = fixture(t)
  create('one')
  deliver('one', '首份')
  act('one', 'request-supplement', '补齐')
  const second = { ...first, round: 2, kind: 'supplement', materialVersion: 'v2',
    parentId: 'one', parentResultHash: task('one').resultHash }
  writeFileSync(file('one.result.part'), '')
  assert.throws(() => create('two', second), rejected)
  rmSync(file('one.result.part'))
  create('two', second)
  deliver('two', '补件')
  act('two', 'accept', '齐全')
  const third = { ...first, round: 3, kind: 'review', materialVersion: 'v3',
    parentId: 'two', parentResultHash: task('two').resultHash }
  const initial = readFileSync(file('one.result.json'))
  writeFileSync(file('one.result.json'), '{}')
  assert.throws(() => create('three', third), rejected)
  writeFileSync(file('one.result.json'), initial)
  create('three', third)
  writeFileSync(file('one.receipt.json'), JSON.stringify({
    resultHash: task('one').resultHash, decision: 'accept', reason: '迟到'
  }))
  issue({ op: 'scan' })
  assert.equal(task('one').status, 'returned')
  assert.ok(board().problems.some(p => p.file === 'one.receipt.json' && p.reason.includes('已退补')))
  try { act('three', 'prepare') } catch (error) { assert.ok(rejected(error)) }
  assert.ok(['pending', 'held'].includes(task('three').status))
  assert.equal(task('three').prompt, '')
})
