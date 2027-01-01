import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { retrospective } from '../server/qa-retro.ts'
import { Queue } from '../server/queue.ts'
import { followupContext } from '../shared/rounds.ts'

const context = { projectId: 'yakusokux-qa', externalId: 'case', attemptId: 'run',
  materialVersion: 'v1', round: 1, maxRounds: 3 }
const draft = { op: 'create-linked', id: 'one', from: 'dot', title: '私有题目', body: '私有题面', context }

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'collab-retro-'))
  let time = 100
  const queue = new Queue(root, () => time)
  t.after(() => { queue.close(); rmSync(root, { recursive: true, force: true }) })
  const board = () => ({ ...queue.board(true), diagnostics: queue.diagnostics() })
  const task = (id: string) => board().tasks.find(t => t.id === id)!
  function issue(at: number, data: object) {
    time = at
    queue.command(data, true)
  }
  const act = (at: number, id: string, action: string, text = '私有理由') =>
    issue(at, { op: 'action', id, action, text, version: task(id).version })
  return { board, issue, act, task }
}

test('按停服快照复盘，只计本次暂停与退补等待，审核和文件异常不重复计时', t => {
  const { board, issue, act, task } = fixture(t)
  issue(100, { ...draft, id: 'other', context: { ...context, attemptId: 'other' } })
  act(110, 'other', 'hold')
  issue(120, draft)
  issue(130, draft)
  issue(140, draft)
  act(150, 'one', 'hold')
  act(160, 'one', 'approval', 'codex')
  act(200, 'one', 'resume')
  act(210, 'one', 'prepare')
  act(220, 'one', 'sent')
  act(230, 'one', 'complete', '私有答案')
  act(240, 'one', 'request-supplement')
  const pending = retrospective(board(), 'case', 'run', 260)
  assert.deepEqual(pending.summary.openRounds, ['one'])
  assert.equal(pending.summary.holdOrReturnMs, 70)
  issue(300, { ...draft, id: 'two', context: followupContext(task('one'), 'v2') })
  act(310, 'two', 'hold')
  const snapshot = board()
  snapshot.diagnostics.push({ id: 'two', log: { truncated: true, events: [
    { at: 315, version: 2, phase: 'pending', operation: 'files', code: 'asset-conflict', recoveredAt: 325 },
    { at: 326, version: 2, phase: 'pending', operation: 'read', code: 'held', repeats: 2, lastAt: 330 }
  ] } })
  const before = structuredClone(snapshot)
  const retro = retrospective(snapshot, 'case', 'run', 340)
  assert.deepEqual(snapshot, before)
  assert.deepEqual(retro, retrospective(snapshot, 'case', 'run', 340))
  assert.deepEqual(retro.summary, { openRounds: ['two'], holds: 2, returns: 1, holdOrReturnMs: 140,
    creationRetries: 2, refusedOperations: 3, fileIncidents: 1, diagnosticsTruncated: true })
  assert.equal(retro.current?.blockedMs, 30)
  assert.equal(retro.rounds[0].holds[0].approvalAt, 160)
  assert.equal(retro.rounds[0].supplement?.durationMs, 60)
  assert.equal(retro.rounds[1].materialVersion, 'v2')
  assert.equal(retro.rounds[1].diagnostics[0].durationMs, 10)
  assert.doesNotMatch(JSON.stringify(retro), /私有|collab-retro-|other|[0-9a-f]{64}/)
})

test('区分缺件、待验读和未开放的实际材料，拒收本身不推断为工程故障', t => {
  const { board, issue, act } = fixture(t)
  const slot = { phase: 'input', key: 'A', source: 'dot', version: 'v1', state: 'missing' }
  issue(100, { ...draft, op: 'pack', materials: { independent: true,
    files: [slot, { ...slot, phase: 'actual', key: 'secret' }] } })
  const snapshot = board()
  const m = snapshot.tasks[0].materials!
  m.files.push({ key: 'B', phase: 'input', source: 'dot', version: 'v1', at: 110, state: 'delivered',
    file: '/private/file', sha256: 'a'.repeat(64) })
  const retro = retrospective(snapshot, 'case', 'run', 200)
  assert.equal(retro.current?.blocker, 'missing-files')
  assert.deepEqual(retro.rounds[0].gaps.map(f => [f.key, f.state]), [['A', 'missing'], ['B', 'delivered']])
  assert.doesNotMatch(JSON.stringify(retro), /secret|private|[0-9a-f]{64}/)
  issue(220, { ...draft, id: 'two', context: { ...context, attemptId: 'different' } })
  act(230, 'two', 'prepare')
  act(240, 'two', 'complete', 'PRODUCT_FAIL')
  act(250, 'two', 'reject')
  const rejected = retrospective(board(), 'case', 'different', 260)
  assert.equal(rejected.current?.status, 'rejected')
  assert.deepEqual(rejected.summary.openRounds, [])
  assert.deepEqual(rejected.suggestions, [])
  assert.doesNotMatch(JSON.stringify(rejected), /PRODUCT_FAIL|私有/)
})

test('无关联、时钟倒退或暂停记录缺失时不推测耗时', t => {
  const { board, issue, act } = fixture(t)
  issue(100, draft)
  act(200, 'one', 'hold')
  const snapshot = board()
  const absent = retrospective(snapshot, 'case', 'unknown', 240)
  assert.equal(absent.current, null)
  assert.equal(absent.summary.holdOrReturnMs, null)
  assert.deepEqual(absent.rounds, [])
  assert.equal(retrospective(snapshot, 'case', 'run', 190).summary.holdOrReturnMs, null)
  snapshot.tasks[0].history.pop()
  assert.equal(retrospective(snapshot, 'case', 'run', 240).summary.holdOrReturnMs, null)
  act(260, 'one', 'resume')
  const partial = board()
  partial.tasks[0].history.splice(1)
  assert.equal(retrospective(partial, 'case', 'run', 280).summary.holdOrReturnMs, null)
})
