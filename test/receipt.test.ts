import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { serve } from '../server/http.ts'
import { Queue } from '../server/queue.ts'
import { attention } from '../shared/attention.ts'
import { report } from '../server/report.ts'

const draft = { op: 'create', id: 'Review', from: 'dot', title: '核对逆序', body: '逆序写出 a73q' }
const answer = 'q37a'
const idle = {
  target: draft.from,
  dedicated: true,
  loggedIn: true,
  idle: true,
  background: true,
  unchanged: true,
  input: 'empty'
}
const matches = { ...idle, input: 'matches' }

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'collab-receipt-'))
  let now = Date.now()
  let q = new Queue(root, () => now)
  t.after(() => {
    q.close()
    rmSync(root, { recursive: true, force: true })
  })
  q.command(draft, true)
  const board = () => q.board(true)
  const task = () => board().tasks[0]
  const { id, inputHash, resultFile } = task()
  const receiptFile = join(root, 'exchange', id + '.receipt.json')
  // Compute the expected digest from the example, independently of Queue's stored result.
  const raw = JSON.stringify({ id, inputHash, result: answer })
  const resultHash = createHash('sha256').update(raw).digest('hex')
  const issue = (data: object) => {
    q.command({ id, version: task().version, ...data }, true)
    return task()
  }
  const reopen = (whileStopped?: () => void, exchange?: string) => {
    q.close()
    whileStopped?.()
    q = new Queue(root, () => now, exchange)
    q.scan()
  }
  return {
    task,
    board,
    reopen,
    issue,
    beforeFinalScan(write: () => void) {
      const list = q.exchange.list.bind(q.exchange)
      let scans = 0
      q.exchange.list = () => {
        if (++scans === 2) {
          q.exchange.list = list
          write()
        }
        return list()
      }
    },
    advance(ms: number) {
      now += ms
    },
    scan() {
      q.scan()
    },
    action: (action: string, text?: string) => issue({ op: 'action', action, text }),
    pause: (paused: boolean) => issue({ op: 'pause', revision: board().revision, paused }),
    gate: (facts: object = idle) => issue({ op: 'assist', stage: 'receipt-gate', facts }),
    verify: (facts: object = matches) => issue({ op: 'assist', stage: 'receipt-verify', facts }),
    resumeReceipt: (facts: object) => issue({ op: 'assist', stage: 'resume-receipt', facts }),
    result(valid = true) {
      writeFileSync(
        resultFile,
        JSON.stringify({ result: answer, inputHash: valid ? inputHash : 'wrong' })
      )
      q.scan()
    },
    receipt(decision = 'accept', offline = false, reason = '人工复核') {
      const save = () =>
        writeFileSync(receiptFile, JSON.stringify({ resultHash, decision, reason }))
      if (offline) return reopen(save)
      save()
      q.scan()
    },
    withdraw() {
      renameSync(receiptFile, receiptFile + '.saved')
      q.scan()
    }
  }
}

test('签收命令只提示原发起方，核对与确认已发送各一次，原件回执决定最终状态', async () => {
  const root = mkdtempSync(join(tmpdir(), 'collab-receipt-cli-'))
  const app = await serve(root, 0)
  const port = new URL(app.url).port
  async function cli(verb: string, id: string, version: number, facts?: object) {
    const args = ['server/assist.ts', verb, id, String(version)]
    if (facts) args.push(JSON.stringify(facts))
    const { stdout } = await promisify(execFile)(process.execPath, args, {
      env: { ...process.env, COLLAB_PORT: port }
    })
    return JSON.parse(stdout)
  }
  try {
    for (const from of ['dot', 'muse']) {
      const id = 'Origin-' + from
      const state = () => app.service.state().tasks.find((t) => t.id === id)!
      app.service.command({ ...draft, id, from })
      const { inputHash, resultFile } = state()
      writeFileSync(resultFile, JSON.stringify({ inputHash, result: answer }))
      app.service.command({ op: 'scan' })
      const initial = state()
      assert.equal(initial.status, 'receipt')
      assert.ok(initial.resultHash)
      const wrong = await cli('receipt-gate', id, initial.version, { ...idle, target: initial.to })
      assert.equal(wrong.next, 'stop')
      assert.equal(wrong.status, 'held')
      assert.equal(wrong.prompt, undefined)
      app.service.command({ op: 'action', action: 'resume', id, version: wrong.version })
      const gate = await cli('receipt-gate', id, state().version, { ...idle, target: from })
      assert.equal(gate.next, 'fill-once')
      assert.equal(state().receiptDelivery, 'review')
      assert.ok(gate.prompt.includes(from) && gate.prompt.includes(initial.resultHash))
      assert.ok(gate.prompt.includes('最多 500 个 UTF-16 码元'))
      assert.ok(gate.prompt.includes(id + '.receipt.part'))
      for (const ext of ['input', 'result', 'receipt'])
        assert.ok(gate.prompt.includes(id + '.' + ext + '.json'))
      assert.ok(!gate.prompt.includes(draft.body) && !gate.prompt.includes(answer))
      await assert.rejects(cli('receipt-sent', id, gate.version))
      const verified = await cli('receipt-verify', id, gate.version, { ...matches, target: from })
      assert.equal(verified.next, 'submit-once')
      assert.equal(verified.prompt, undefined)
      assert.equal(state().receiptDelivery, 'verified')
      await assert.rejects(cli('receipt-verify', id, verified.version, { ...matches, target: from }))
      let submitVersion = verified.version
      if (from === 'muse') {
        app.service.command({ op: 'action', action: 'hold', id, version: verified.version, text: '点击前停止' })
        const facts = { ...matches, target: from, inputHash, resultHash: initial.resultHash,
          confirmedUnsent: true, ownerConfirmed: true }
        const held = state()
        const resumed = await cli('resume-receipt', id, held.version, facts)
        assert.deepEqual(resumed, { id, version: held.version + 1, status: 'receipt', next: 'stop' })
        await assert.rejects(cli('resume-receipt', id, held.version, facts))
        await assert.rejects(cli('receipt-gate', id, resumed.version, { ...idle, target: from }))
        const checked = await cli('receipt-verify', id, resumed.version, { ...matches, target: from })
        assert.equal(checked.next, 'submit-once')
        assert.equal(checked.prompt, undefined)
        submitVersion = checked.version
      }
      const sent = await cli('receipt-sent', id, submitVersion)
      assert.equal(sent.next, 'stop')
      assert.equal(sent.status, 'receipt')
      assert.equal(state().receiptDelivery, 'sent')
      await assert.rejects(cli('receipt-sent', id, sent.version))
      const decision = from === 'dot' ? 'accept' : 'reject'
      writeFileSync(
        join(root, 'exchange', id + '.receipt.json'),
        JSON.stringify({ resultHash: initial.resultHash, decision, reason: '回读原件后的独立决定' })
      )
      app.service.command({ op: 'scan' })
      assert.equal(state().status, decision === 'accept' ? 'accepted' : 'rejected')
    }
    assert.deepEqual(app.service.state().problems, [])
    assert.equal(app.service.state().tasks.length, 2)
  } finally {
    await app.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('签收原稿绑定首次登记时的共享区，迁移后同号同内容也不能向旧位置提交', (t) => {
  const f = setup(t)
  f.result()
  const original = f.board().folder
  const moved = original + '-moved'
  f.reopen(() => renameSync(original, moved), moved)
  const { inputHash, resultHash } = f.gate()
  const proof = { ...matches, inputHash, resultHash, ownerConfirmed: true, confirmedUnsent: true }
  f.verify()
  f.action('hold', '提交前中断')
  f.reopen(() => renameSync(moved, original))
  const before = f.task()
  assert.equal(before.receiptDraftBlocked, 'folder-unverified')
  assert.doesNotMatch(attention(f.board(), before, Date.now()).next, /按原稿恢复/)
  assert.throws(() => f.resumeReceipt(proof), /共享目录/)
  assert.deepEqual(f.task(), before)
  f.reopen(() => renameSync(original, moved), moved)
  assert.equal(f.task().receiptDraftBlocked, undefined)
  assert.equal(f.resumeReceipt(proof).receiptDelivery, 'review')
  assert.equal(f.verify().receiptDelivery, 'verified')
})

test('点击前被打断的签收请求只允许复核原稿一次，不再填入，仍需新鲜的提交前观察', (t) => {
  const f = setup(t)
  f.result()
  const { inputHash, resultHash } = f.gate()
  const proof = { ...matches, inputHash, resultHash, ownerConfirmed: true, confirmedUnsent: true }
  f.verify()
  f.action('hold', '点击前停止')
  f.reopen()
  const saved = f.task()
  assert.match(attention(f.board(), saved, Date.now()).next, /按原稿恢复/)
  for (const bad of [{ ownerConfirmed: false }, { confirmedUnsent: false }, { inputHash: '' },
    { resultHash: '' }, { input: 'empty' }, { input: 'draft' }, { idle: false }, { target: 'muse' },
    { unchanged: false }, { needsApproval: true }, { background: false }]) {
    assert.throws(() => f.resumeReceipt({ ...proof, ...bad }))
    assert.deepEqual(f.task(), saved)
  }
  f.pause(true)
  assert.throws(() => f.resumeReceipt(proof))
  f.pause(false)
  const ready = f.resumeReceipt(proof)
  assert.equal(ready.status, 'receipt')
  assert.equal(ready.receiptDelivery, 'review')
  assert.equal(ready.holdInfo, undefined)
  assert.throws(() => f.gate())
  assert.throws(() => f.action('receipt-sent'))
  assert.equal(f.verify().receiptDelivery, 'verified')
  f.action('hold', '再次中断')
  f.reopen()
  assert.equal(f.task().receiptDraftBlocked, 'already-rechecked')
  assert.match(attention(f.board(), f.task(), Date.now()).next, /已用/)
  assert.throws(() => f.resumeReceipt(proof))
})

test('签收原稿中断时先提示本人审核，普通文本单回执在写也立即列入待办', t => {
  const f = setup(t)
  f.result()
  f.gate()
  f.verify()
  f.action('approval', 'dot')
  assert.match(attention(f.board(), f.task(), Date.now()).next, /审核/)
  const g = setup(t)
  g.result()
  g.gate()
  g.verify()
  const sent = g.action('receipt-sent')
  const inbox = () => {
    const reportData = report(g.board(), 'inbox', '', {})
    if (!('tasks' in reportData)) throw new Error('缺少待办')
    return reportData.tasks
  }
  assert.deepEqual(inbox(), [])
  const part = join(g.board().folder, draft.id + '.receipt.part')
  writeFileSync(part, '在途')
  g.scan()
  assert.equal(inbox()[0].pendingWrite, true)
  assert.equal(inbox()[0].attention.owner, 'operator')
  assert.equal(g.task().version, sent.version)
  rmSync(part)
  g.scan()
  assert.deepEqual(inbox(), [])
  assert.deepEqual(g.task(), sent)
})

test('未核对、已经发送、已有回执或正在写入时均不接受原稿恢复', (t) => {
  for (const kind of ['review', 'sent', 'staged', 'part', 'expired']) {
    const f = setup(t)
    f.result()
    const { inputHash, resultHash, resultFile } = f.gate()
    if (kind !== 'review') f.verify()
    if (kind === 'sent') f.action('receipt-sent')
    f.action('hold', '中断')
    if (kind === 'staged') f.receipt()
    if (kind === 'part') writeFileSync(join(resultFile, '..', draft.id + '.receipt.part'), 'pending')
    const proof = { ...matches, inputHash, resultHash, ownerConfirmed: true, confirmedUnsent: true }
    if (kind === 'expired') {
      f.resumeReceipt(proof)
      f.advance(120000)
      assert.equal(f.verify().status, 'held')
    } else {
      assert.throws(() => f.resumeReceipt(proof))
      assert.equal(f.task().status, 'held')
    }
  }
})

test('签收和暂存按同一上限校验，超长理由不截断或自动签收', (t) => {
  for (const held of [false, true]) {
    for (const extra of ['', '字']) {
      const f = setup(t)
      f.result()
      if (held) f.action('hold', '占用')
      const reason = '核'.repeat(498) + '📝' + extra
      f.receipt('accept', false, reason)
      if (extra) {
        assert.equal(f.task().status, held ? 'held' : 'receipt')
        assert.equal(f.task().heldDecision, undefined)
        assert.match(f.board().problems[0].reason, /决定理由.*500/)
      } else {
        assert.deepEqual(f.board().problems, [])
        if (held) assert.equal(f.action('resume').status, 'accepted')
        assert.equal(f.task().status, 'accepted')
        assert.equal(f.task().reason, reason)
      }
    }
  }
})

test('待签收时遇到草稿或全局暂停，暂存决定直到本人继续', (t) => {
  for (const cause of ['draft', 'pause', 'hold']) {
    const f = setup(t)
    f.result()
    if (cause === 'pause') f.pause(true)
    if (cause === 'hold') f.action('hold', '原发起方占用')
    else f.gate(cause === 'draft' ? { ...idle, input: 'draft' } : idle)
    assert.equal(f.task().status, 'held')
    assert.equal(f.task().previous, 'receipt')
    assert.equal(f.task().receiptDelivery, undefined)
    f.receipt('reject')
    f.advance(3_600_000)
    f.reopen()
    assert.equal(f.task().heldDecision?.decision, 'reject')
    if (cause === 'pause') {
      assert.throws(() => f.action('resume'))
      f.pause(false)
    }
    assert.equal(f.task().status, 'held')
    assert.equal(f.action('resume').status, 'rejected')
    assert.throws(() => f.gate())
  }
})

test('签收提交前遇到错端、切回、文本变化、重启或超时，不允许误发及重复登记', (t) => {
  for (const cause of ['target', 'background', 'input', 'restart', 'timeout', 'pause']) {
    const f = setup(t)
    f.result()
    f.gate()
    const facts = { ...matches }
    if (cause === 'target') facts.target = 'muse'
    if (cause === 'background') facts.background = false
    if (cause === 'input') facts.input = 'draft'
    if (cause === 'restart') f.reopen()
    if (cause === 'timeout') f.advance(120_000)
    if (cause === 'pause') {
      f.pause(true)
      f.pause(false)
    }
    const held = f.verify(facts)
    assert.equal(held.status, 'held')
    assert.equal(held.previous, 'receipt')
    assert.ok(held.reason)
    f.reopen()
    assert.deepEqual(f.task(), held)
    assert.equal(f.action('resume').status, 'receipt')
    assert.throws(() => f.gate())
    assert.throws(() => f.action('receipt-sent'))
  }
})

test('核对成功到返回许可之间出现同号临时件或错件，取件、签收及原稿恢复都应持久暂停', (t) => {
  for (const stage of ['task', 'receipt', 'resumed']) {
    for (const suffix of ['.receipt.part', '.result.part', '.receipt.json']) {
      const f = setup(t)
      if (stage === 'task') {
        f.issue({ op: 'assist', stage: 'gate', facts: { ...idle, target: 'muse' } })
      } else {
        f.result()
        const { inputHash, resultHash } = f.gate()
        if (stage === 'resumed') {
          f.verify()
          f.action('hold', '尚未点击')
          f.resumeReceipt({ ...matches, inputHash, resultHash, ownerConfirmed: true, confirmedUnsent: true })
        }
      }
      const file = join(f.board().folder, draft.id + suffix)
      f.beforeFinalScan(() => writeFileSync(file, '在途或无效'))
      const held = stage === 'task'
        ? f.issue({ op: 'assist', stage: 'verify', facts: { ...matches, target: 'muse' } })
        : f.verify()
      assert.equal(held.status, 'held', stage + suffix)
      assert.equal(held.previous, stage === 'task' ? 'review' : 'receipt')
      renameSync(file, file + '.saved')
      f.reopen()
      assert.equal(f.task().status, 'held')
    }
  }
})

test('最终核对不干扰其他单、已生效的回执及返回许可后才开始的交付', (t) => {
  const f = setup(t)
  f.result()
  f.gate()
  const dir = f.board().folder
  f.beforeFinalScan(() => writeFileSync(join(dir, 'Other.receipt.part'), '在途'))
  assert.equal(f.verify().receiptDelivery, 'verified')
  writeFileSync(join(dir, draft.id + '.receipt.part'), '已提交，正在写入')
  f.scan()
  assert.equal(f.action('receipt-sent').receiptDelivery, 'sent')

  const other = setup(t)
  other.result()
  const { resultHash } = other.gate()
  const receipt = join(other.board().folder, draft.id + '.receipt.json')
  other.beforeFinalScan(() => {
    writeFileSync(receipt, JSON.stringify({ resultHash, decision: 'accept', reason: '已验算' }))
    writeFileSync(receipt.replace(/\.json$/, '.part'), '在途')
  })
  assert.equal(other.verify().status, 'accepted')
})

test('签收登记、提交前核对、已发三个阶段重开都不重发，离线回执仍可补收', (t) => {
  for (const stage of ['review', 'verified', 'sent']) {
    const f = setup(t)
    assert.throws(() => f.gate())
    f.result()
    f.gate()
    if (stage !== 'review') f.verify()
    if (stage === 'sent') f.action('receipt-sent')
    const saved = f.task()
    assert.equal(saved.receiptDelivery, stage)
    f.reopen()
    assert.deepEqual(f.task(), saved)
    assert.throws(() => f.gate())
    assert.throws(() => f.action('prepare'))
    f.receipt('accept', true)
    const accepted = f.task()
    assert.equal(accepted.status, 'accepted')
    assert.throws(() => f.action('receipt-sent'))
    f.reopen()
    assert.deepEqual(f.task(), accepted)
  }
})

test('已撤回的待处理任务不接受迟到的结果和签收，移出回执后重新核对也不能重投', (t) => {
  const f = setup(t)
  const cancelled = f.action('cancel')
  f.result()
  f.receipt()
  f.reopen()
  assert.equal(f.task().status, 'cancelled')
  assert.equal(f.task().id, cancelled.id)
  assert.ok(f.board().problems.length)
  f.withdraw()
  f.scan()
  assert.equal(f.task().status, 'cancelled')
  assert.throws(() => f.gate())
  assert.throws(() => f.action('prepare'))
})

test('已发现的提前回执不随结果到达自动生效，原件移出后才接受新决定', (t) => {
  for (const invalidResult of [false, true]) {
    const f = setup(t)
    if (invalidResult) f.result(false)
    f.receipt()
    assert.ok(f.board().problems.length)
    f.reopen()
    f.result()
    assert.equal(f.task().status, 'receipt')
    assert.ok(f.board().problems.some((p) => p.file === draft.id + '.receipt.json'))
    assert.throws(() => f.action('accept', '不能直接覆盖'))
    f.receipt('reject')
    f.reopen()
    assert.equal(f.task().status, 'receipt')
    f.withdraw()
    assert.deepEqual(f.board().problems, [])
    assert.equal(f.gate().receiptDelivery, 'review')
    f.receipt('reject')
    assert.equal(f.task().status, 'rejected')
  }
})
