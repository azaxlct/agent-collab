import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { assist } from '../server/assist.ts'
import { serve } from '../server/http.ts'
import { Queue } from '../server/queue.ts'

const draft = { op: 'create', id: 'one', title: '一', body: '需要审核的字样本身不能触发提醒', from: 'dot' }
const idle = {
  target: 'muse', dedicated: true, loggedIn: true, background: true,
  unchanged: true, idle: true, input: 'empty'
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'collab-approval-'))
  let time = Date.now()
  let q = new Queue(root, () => time)
  t.after(() => {
    q.close()
    rmSync(root, { recursive: true, force: true })
  })
  q.command(draft, true)
  const task = () => q.board(true).tasks[0]
  const issue = (command: object) => {
    q.command({ id: draft.id, version: task().version, ...command }, true)
    return task()
  }
  return {
    task,
    action: (action: string, text?: string) => issue({ op: 'action', action, text }),
    observe: (stage: string, facts: object) => issue({ op: 'assist', stage, facts }),
    advance(ms: number) {
      time += ms
      q.scan()
    },
    deliver(type: 'result' | 'receipt', value: object) {
      writeFileSync(join(root, 'exchange', draft.id + '.' + type + '.json'), JSON.stringify(value))
      q.scan()
    },
    restart() {
      q.close()
      q = new Queue(root, () => time)
      q.scan()
    }
  }
}

test('本人审核标记保留原暂停原因和起点，迟到交付、暂存签收和重启都不能解锁', (t) => {
  const { task, action, advance, deliver, restart } = fixture(t)
  const held = action('hold', '等待核实')
  const origin = { version: held.version, since: held.updatedAt }
  assert.deepEqual(held.holdInfo, origin)
  advance(65_000)
  deliver('result', { inputHash: held.inputHash, result: '结果' })
  advance(55_000)
  deliver('receipt', { resultHash: task().resultHash, decision: 'accept', reason: '已核实' })
  assert.deepEqual(task().holdInfo, origin)
  action('approval', 'codex')
  advance(61_000)
  restart()
  const saved = task()
  assert.deepEqual(saved.holdInfo, { ...origin, approval: 'codex' })
  assert.equal(saved.status, 'held')
  assert.equal(saved.previous, 'receipt')
  assert.equal(saved.reason, held.reason)
  assert.equal(saved.heldDecision?.decision, 'accept')
  assert.deepEqual(action('approval', 'codex'), saved)
  assert.throws(() => action('approval', 'muse'), /其他审核来源/)
  assert.equal(action('resume').status, 'accepted')
  assert.equal(task().holdInfo, undefined)
  assert.throws(() => action('approval', 'codex'), /不能暂停/)
})

test('投递和委托签收只识别明确的目标专用会话，审核观察永不放行，草稿不入账', (t) => {
  const { task, action, observe, deliver } = fixture(t)
  const approval = { ...idle, needsApproval: true, input: '私密草稿' }
  for (const invalid of [{ target: 'dot' }, { dedicated: false }, { input: 'empty', needsApproval: 'true' }]) {
    const held = observe('gate', { ...approval, ...invalid })
    assert.equal(held.status, 'held')
    assert.equal(held.holdInfo?.approval, undefined)
    action('resume')
  }
  const gate = observe('gate', approval)
  assert.equal(gate.holdInfo?.approval, 'muse')
  assert.equal(gate.prompt, '')
  const confirm = { ...idle, ownerConfirmed: true, inputHash: gate.inputHash }
  assert.throws(() => observe('resume-pending', { ...confirm, needsApproval: true }), /审核/)
  assert.deepEqual(task(), gate)
  assert.equal(observe('resume-pending', confirm).holdInfo, undefined)
  assert.equal(observe('gate', idle).status, 'review')
  const verify = observe('verify', { ...approval, input: 'matches' })
  assert.equal(verify.holdInfo?.approval, 'muse')
  assert.equal(verify.previous, 'review')
  assert.equal(verify.prompt, '')
  action('resume')
  assert.equal(observe('verify', { ...idle, input: 'matches' }).status, 'held')
  deliver('result', { inputHash: gate.inputHash, result: '交付' })
  action('resume')
  const original = { ...approval, target: 'dot' }
  assert.equal(observe('receipt-gate', original).holdInfo?.approval, 'dot')
  action('resume')
  observe('receipt-gate', { ...idle, target: 'dot' })
  const stop = observe('receipt-verify', original)
  assert.equal(stop.holdInfo?.approval, 'dot')
  assert.equal(stop.receiptDelivery, 'review')
  assert.equal(stop.status, 'held')
  assert.ok(!JSON.stringify(stop).includes('私密草稿'))
})

test('新暂停有独立版本，获准同号继续、撤回和过期清除审核标记', (t) => {
  const { task, action, advance } = fixture(t)
  action('prepare')
  action('sent')
  const prior = action('approval', 'codex')
  assert.equal(action('resume-unstarted', '本人同意且对方确认未执行').holdInfo, undefined)
  assert.notEqual(action('approval', 'dot').holdInfo?.version, prior.holdInfo?.version)
  advance(86_400_000)
  assert.equal(task().status, 'expired')
  assert.equal(task().holdInfo, undefined)
  const second = fixture(t)
  second.action('approval', 'dot')
  assert.equal(second.action('cancel').holdInfo, undefined)
})

test('命令行审批仅显示来源和操作摘要，拒绝非法来源、旧版本及重复提交许可', async () => {
  const root = mkdtempSync(join(tmpdir(), 'collab-approval-cli-'))
  const app = await serve(root, 0)
  const cli = (...args: string[]) => assist(args, Number(new URL(app.url).port))
  try {
    app.service.command(draft)
    await assert.rejects(cli('approval', draft.id, '1', 'other'), /审核来源/)
    const response = await cli('approval', draft.id, '1', 'codex')
    assert.deepEqual(response, { id: 'one', status: 'held', version: 2, next: 'stop' })
    await assert.rejects(cli('approval', draft.id, '1', 'codex'), /最新状态/)
    assert.deepEqual(await cli('approval', draft.id, '2', 'codex'), response)
    const list = await cli('list')
    assert.ok(list && 'tasks' in list)
    assert.equal(list.tasks[0].approval, 'codex')
    assert.ok(!JSON.stringify(list).includes(draft.body))
  } finally {
    await app.close()
    rmSync(root, { recursive: true, force: true })
  }
})
