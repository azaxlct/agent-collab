import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { Board, Task } from '../shared/model.ts'
import { barkConfig, Reminders, type Dispatch } from '../server/reminders.ts'
import { Service } from '../server/service.ts'

const repo = 'example/reminders'
function fixture(t: TestContext, seconds = 180, fail = false) {
  const dir = mkdtempSync(join(tmpdir(), 'reminder-'))
  mkdirSync(join(dir, 'private'))
  const record = join(dir, 'private', 'reminders.json')
  t.mock.timers.enable({ apis: ['Date','setTimeout'], now: 1_000_000 })
  const board: Board = { tasks: [], problems: [], folder: 'secret', listening: true, paused: false, revision: 0 }
  const events = new EventEmitter()
  const service = Object.assign(events, { state: () => board, reconcile: () => events.emit('reconciled') })
  const notices: unknown[] = []
  const recordsAtDispatch: string[] = []
  const send: Dispatch = async (owner, notice) => {
    assert.equal(owner, repo)
    recordsAtDispatch.push(readFileSync(record, 'utf8'))
    notices.push(notice)
    if (fail) throw new Error('never log this')
    return '456'
  }
  const open = () => {
    const reminders = new Reminders(dir, { repo, seconds }, send)
    reminders.start(service)
    return reminders
  }
  let current = open()
  t.after(() => {
    current.close()
    rmSync(dir, { force: true, recursive: true })
  })
  function task(status: Task['status'], extra: Partial<Task> = {}) {
    return { status, id: 'privateID', version: 1, updatedAt: Date.now(), from: 'dot', to: 'muse',
      title: 'not for sharing', reason: '需要我审核', ...extra } as Task
  }
  return {
    task, board, notices, record, recordsAtDispatch, service,
    report: () => current.state(),
    refresh: () => service.emit('reconciled'),
    tick: (ms: number) => t.mock.timers.tick(ms),
    close: () => current.close(),
    permission: () => current.permission(),
    restart: () => { current.close(); current = open() }
  }
}

test('Bark 需显式选择仓库，默认 180 秒，阈值可配置，拒绝异常地址和时间', () => {
  assert.equal(barkConfig(), undefined)
  assert.deepEqual(barkConfig(repo), { repo, seconds: 180 })
  assert.equal(barkConfig(repo, '45')?.seconds, 45)
  for (const name of ['url', 'user/..', 'x/y/z', 'x/y?q=1', 'a/hi there', 'https://example.org'])
    assert.throws(() => barkConfig(name))
  for (const value of ['0', '3m', '-10', ' ', '2147484', '0.8']) assert.throws(() => barkConfig(repo, value))
  assert.throws(() => barkConfig(undefined, '60'))
})

test('明确需审核立即通知，同次暂停即使暂存结果或重启也不再发，恢复后新暂停独立计时', async (t) => {
  const f = fixture(t)
  const held = f.task('held', { holdInfo: { approval: 'muse', since: Date.now(), version: 1 } })
  f.board.tasks = [held]
  f.refresh()
  assert.deepEqual(f.notices, [{ kind: 'review', source: 'muse' }])
  await Promise.resolve()
  assert.equal(f.report().latest?.runId, '456')
  assert.equal(f.report().latest?.state, 'dispatched')
  held.version++
  held.previous = 'receipt'
  f.refresh()
  f.restart()
  f.tick(600000)
  assert.equal(f.notices.length, 1)
  f.board.tasks = [f.task('pending', { version: 3 })]
  f.refresh()
  f.board.tasks = [f.task('held', { version: 4 })]
  f.refresh()
  f.tick(179999)
  assert.equal(f.notices.length, 1)
  f.tick(1)
  assert.deepEqual(f.notices[1], { kind: 'blocked', source: 'workspace' })
  assert.equal(f.board.revision, 0)
})

test('补获审核信号时提前通知，普通 review 和 receipt 不能直接认作需人工同意', (t) => {
  const f = fixture(t, 15)
  const held = f.task('held', { holdInfo: { version: 1, since: Date.now() } })
  f.board.tasks = [held, f.task('review', { id: 'a' }), f.task('receipt', { id: 'b' })]
  f.refresh()
  f.tick(14000)
  assert.equal(f.notices.length, 0)
  held.holdInfo!.approval = 'codex'
  f.refresh()
  assert.deepEqual(f.notices, [{ kind: 'review', source: 'codex' }])
  f.tick(1000)
  assert.deepEqual(f.notices.slice(1), [{ kind: 'blocked', source: 'workspace' }])
})

test('已发阻塞提醒后才确认需本人审批，立即补发一次审核提醒，重启和迟到交付不重复', (t) => {
  const f = fixture(t)
  const held = f.task('held', { holdInfo: { version: 1, since: Date.now() } })
  f.board.tasks = [held]
  f.refresh()
  f.tick(180000)
  assert.deepEqual(f.notices, [{ kind: 'blocked', source: 'workspace' }])
  f.restart()
  held.version++
  held.holdInfo!.approval = 'dot'
  f.refresh()
  const expected = [{ kind: 'blocked', source: 'workspace' }, { kind: 'review', source: 'dot' }]
  assert.deepEqual(f.notices, expected)
  held.version++
  held.previous = 'receipt'
  f.refresh()
  f.restart()
  f.tick(3600000)
  assert.deepEqual(f.notices, expected)
  assert.equal(f.report().waiting, 0)
})

test('兼容旧版暂停记录，重启不重发，随后补记的明确审核仍可提醒', (t) => {
  const f = fixture(t)
  const since = Date.now() - 200000
  const a = f.task('held', { id: 'a', holdInfo: { version: 1, since } })
  const b = f.task('held', { id: 'b', holdInfo: { version: 1, since, approval: 'dot' } })
  f.board.tasks = [a, b]
  writeFileSync(f.record, JSON.stringify({ seen: ['a:held:1', 'b:held:1'] }))
  f.restart()
  f.restart()
  assert.deepEqual(f.notices, [])
  a.holdInfo!.approval = 'muse'
  a.version++
  f.refresh()
  f.restart()
  assert.deepEqual(f.notices, [{ kind: 'review', source: 'muse' }])
})

test('待签收超时只在复核请求已实际发出后才指向原发起方', (t) => {
  const f = fixture(t, 5)
  for (const [i, receiptDelivery] of ([undefined, 'review', 'verified', 'sent'] as const).entries()) {
    f.board.tasks = [f.task('receipt', { version: i + 1, receiptDelivery })]
    f.refresh()
    f.tick(5000)
    assert.equal(f.notices.length, i + 1)
    assert.deepEqual(f.notices[i], { kind: 'blocked', source: receiptDelivery === 'sent' ? 'dot' : 'workspace' })
  }
})

test('离线后补判超时，同批同来源合并，静置待办和终态不触发，出现进展重算等待', (t) => {
  const f = fixture(t, 3)
  f.board.tasks = ['pending','accepted','rejected','expired','cancelled'].map((v, i) =>
    f.task(v as Task['status'], { id: String(i) }))
  f.refresh()
  f.tick(60000)
  assert.equal(f.notices.length, 0)
  f.board.tasks = [f.task('sent'), f.task('sent', { id: 'second' })]
  f.refresh()
  f.close()
  f.tick(3600000)
  assert.equal(f.notices.length, 0)
  f.restart()
  assert.deepEqual(f.notices, [{ kind: 'blocked', source: 'muse' }])
  f.board.tasks = [f.task('receipt', { version: 2 })]
  f.refresh()
  f.tick(2500)
  f.board.tasks = [f.task('receipt', { version: 3, receiptDelivery: 'sent' })]
  f.refresh()
  f.tick(2500)
  f.board.tasks = [f.task('accepted', { version: 4 })]
  f.refresh()
  f.tick(3000)
  assert.equal(f.notices.length, 1)
})

test('截止前已落盘的交付、回执和已排除的文件异常不因监听事件稍晚而误报', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 })
  const dir = mkdtempSync(join(tmpdir(), 'reminder-files-'))
  const service = new Service(dir)
  const notices: unknown[] = []
  const reminders = new Reminders(dir, { repo, seconds: 180 }, async (_, notice) => {
    notices.push(notice)
    return 'test'
  })
  try {
    await service.start()
    reminders.start(service)
    const id = 'note'
    const item = service.command({ op: 'create', id, from: 'dot', title: '测试', body: '核对' }).tasks[0]
    const prepared = service.command({ op: 'action', id, version: item.version, action: 'prepare' }).tasks[0]
    service.command({ op: 'action', id, version: prepared.version, action: 'sent' })
    // Keep the watcher callback pending by writing and advancing the clock synchronously.
    t.mock.timers.tick(179999)
    writeFileSync(item.resultFile, JSON.stringify({ inputHash: item.inputHash, result: '交付' }))
    t.mock.timers.tick(1)
    assert.deepEqual(notices, [])
    const task = service.state().tasks[0]
    assert.equal(task.status, 'receipt')
    assert.equal(reminders.state().waiting, 1)
    t.mock.timers.tick(179999)
    writeFileSync(join(dir, 'exchange', id + '.receipt.json'),
      JSON.stringify({ resultHash: task.resultHash, decision: 'accept', reason: '已核对' }))
    t.mock.timers.tick(1)
    assert.equal(service.state().tasks[0].status, 'accepted')
    const invalid = join(dir, 'exchange', 'bad.task.json')
    writeFileSync(invalid, '{')
    assert.equal(service.command({ op: 'scan' }).problems.length, 1)
    t.mock.timers.tick(179999)
    rmSync(invalid)
    t.mock.timers.tick(1)
    assert.deepEqual(service.state().problems, [])
    assert.equal(reminders.state().waiting, 0)
    let rescans = 0
    service.on('reconciled', () => rescans++)
    t.mock.timers.tick(3600000)
    assert.equal(rescans, 0)
    assert.deepEqual(notices, [])
  } finally {
    reminders.close()
    await service.close()
    rmSync(dir, { force: true, recursive: true })
  }
})

test('全局暂停不催办，监听中断和文件异常按首次发现计时，故障解除后可识别新故障', (t) => {
  const f = fixture(t, 5)
  f.board.paused = true
  f.board.tasks = [f.task('sent')]
  f.refresh()
  f.tick(7000)
  assert.equal(f.notices.length, 0)
  f.board.listening = false
  f.refresh()
  f.tick(3000)
  f.restart()
  f.tick(2000)
  assert.deepEqual(f.notices, [{ kind: 'blocked', source: 'workspace' }])
  f.board.listening = true
  f.refresh()
  f.board.problems = [{ file: 'sensitive', reason: 'never send this' }]
  f.refresh()
  f.tick(5000)
  assert.equal(f.notices.length, 2)
  assert.doesNotMatch(readFileSync(f.record, 'utf8'), /sensitive|never/)
})

test('下发结果不明时保留记录，去重文件损坏后停止提醒，不影响工作区', async (t) => {
  const f = fixture(t, 3, true)
  f.board.tasks = [f.task('sent')]
  f.refresh()
  f.tick(4000)
  await Promise.resolve()
  assert.equal(f.report().latest?.state, 'unconfirmed')
  f.restart()
  assert.equal(f.notices.length, 1)
  writeFileSync(f.record, 'bad')
  f.restart()
  f.permission()
  assert.equal(f.report().fault, true)
  assert.equal(f.notices.length, 1)
  assert.equal(f.board.tasks[0].status, 'sent')
})

test('同批不同来源之间中断，只去重已经尝试的组，未开始的组可在重启后提醒', (t) => {
  const f = fixture(t)
  const held = (id: string, approval: 'dot' | 'muse') =>
    f.task('held', { id, holdInfo: { approval, version: 1, since: Date.now() } })
  f.board.tasks = [held('first', 'dot'), held('next', 'muse'), held('also-first', 'dot')]
  f.refresh()
  assert.equal(f.notices.length, 2)
  f.close()
  // Simulate process exit at entry to the first external call.
  writeFileSync(f.record, f.recordsAtDispatch[0])
  f.notices.length = 0
  f.restart()
  f.restart()
  assert.deepEqual(f.notices, [{ kind: 'review', source: 'muse' }])
})

test('Codex 独立权限事件只通知，连续事件合并，关闭后不再动作', (t) => {
  const f = fixture(t)
  f.permission()
  f.restart()
  f.permission()
  assert.deepEqual(f.notices, [{ kind: 'review', source: 'codex' }])
  f.tick(30000)
  f.permission()
  f.close()
  f.permission()
  assert.equal(f.notices.length, 2)
  assert.deepEqual(f.board.tasks, [])
})
