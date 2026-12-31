import assert from 'node:assert/strict'
import test from 'node:test'
import { attention, canComplete, canExpect, canPrepare, hasReadActivity } from '../shared/attention.ts'
import type { Board, Material, Task } from '../shared/model.ts'

const now = Date.UTC(2026, 6, 18, 10)
const hour = 3_600_000
const sent: Task = {
  id: 'task-1', from: 'dot', to: 'muse', title: 'private-title', body: 'private-body',
  status: 'sent', previous: null, reason: '', createdAt: now - hour, updatedAt: now,
  expiresAt: now + hour, version: 3, inputHash: 'a'.repeat(64), inputFile: 'private-path',
  result: null, resultHash: null, resultFile: 'private-result', prompt: 'private-message',
  history: [{ at: now, message: 'private-history' }]
}
const board: Board = { tasks: [sent], listening: true, paused: false, revision: 3, folder: 'private', problems: [] }
const file: Material = { key: 'text', source: 'dot', phase: 'input', version: 'v1', state: 'delivered', at: now }

test('正常等待一小时后只提示核实，已发签收请求仍由原发起方处理', () => {
  const before = structuredClone(board)
  for (const t of [sent, { ...sent, status: 'receipt', receiptDelivery: 'sent' } as const]) {
    assert.equal(attention(board, t, now + hour - 1).needed, false)
    const due = attention(board, t, now + hour)
    assert.equal(due.needed, true)
    assert.equal(due.owner, t === sent ? 'muse' : 'dot')
    assert.equal(due.since, now)
    assert.doesNotMatch(JSON.stringify(due), /private/)
  }
  assert.deepEqual(board, before)
  for (const b of [{ paused: true }, { listening: false }, { problems: [{ file: 'task-1.inputs.json', reason: 'private' }] }]) {
    const item = attention({ ...board, ...b }, sent, now)
    assert.ok(item.needed)
    assert.equal(item.owner, 'operator')
  }
})

test('暂停期间收到交付或暂存决定仍按原暂停时间返回，默认提示没有私密原因', () => {
  const held = attention(board, {
    ...sent, status: 'held', previous: 'receipt', reason: 'private-reason', result: 'private-result',
    heldDecision: { decision: 'accept', reason: 'private-note' }, holdInfo: { version: 2, since: now - hour }
  }, now)
  assert.equal(held.owner, 'operator')
  assert.equal(held.since, now - hour)
  assert.ok(held.needed)
  assert.doesNotMatch(JSON.stringify(held), /private/)
  const returned = { ...sent, status: 'returned' } as const
  const child: Task = { ...sent, id: 'task-2', context: {
    projectId: 'p', externalId: 'e', attemptId: 'a', round: 2, maxRounds: 2, materialVersion: 'v2',
    kind: 'supplement', parentId: sent.id, parentResultHash: 'a'.repeat(64)
  } }
  assert.equal(attention(board, returned, now).needed, true)
  assert.equal(attention({ ...board, tasks: [returned, child] }, returned, now).needed, false)
  assert.equal(attention(board, { ...sent, status: 'expired' }, now).needed, true)
  assert.equal(attention(board, { ...sent, status: 'accepted' }, now).needed, false)
})

test('验读后暂停或原单继续仍保留最后的材料事实，在途回执立即进入待核对', () => {
  for (const action of ['read', 'unreadable'] as const) {
    const t: Task = { ...sent, history: [{ at: now, message: 'private', action, key: 'text' }] }
    const last = attention(board, t, now).last
    assert.notEqual(last, attention(board, sent, now).last)
    t.history.push({ at: now, message: 'private-hold' })
    assert.equal(attention(board, { ...t, status: 'held', previous: 'sent' }, now).last, last)
    t.history.push({ at: now, message: 'private-resume' })
    assert.equal(attention(board, t, now).last, last)
    const pending = attention(board, { ...t, pendingWrite: true }, now)
    assert.ok(pending.needed)
    assert.equal(pending.owner, 'operator')
    assert.doesNotMatch(JSON.stringify(pending), /private/)
  }
})

test('材料未齐或无法读取不放行，独立复核须先锁定再授权，实际材料验读后才允许交付', () => {
  const t: Task = { ...sent, materials: { independent: true, files: [{ ...file }] } }
  const m = t.materials!
  const input = m.files[0]
  for (const state of ['missing', 'collected', 'unreadable'] as const) {
    input.state = state
    assert.deepEqual(attention(board, t, now).missing, ['text'])
    assert.equal(hasReadActivity(t), state === 'unreadable')
    assert.equal(canPrepare(t), false)
  }
  input.state = 'delivered'
  assert.equal(canPrepare(t), false)
  m.inputManifestHash = 'b'.repeat(64)
  assert.equal(canPrepare(t), true)
  assert.equal(canExpect(t), false)
  input.state = 'read'
  assert.ok(hasReadActivity(t) && canExpect(t))
  assert.equal(canComplete(t), false)
  m.expected = { at: now, actor: 'muse', hash: 'c'.repeat(64), expectation: 'private', basis: 'private' }
  assert.equal(canExpect(t), false)
  const awaiting = attention(board, t, now)
  assert.ok(awaiting.needed)
  assert.equal(awaiting.owner, 'operator')
  assert.doesNotMatch(JSON.stringify(awaiting), /private/)
  m.released = { at: now, reason: 'private' }
  m.files.push({ ...file, phase: 'actual', key: 'other' })
  m.actualManifestHash = 'd'.repeat(64)
  m.materialHash = 'e'.repeat(64)
  assert.equal(canComplete(t), false)
  m.files[1].state = 'read'
  assert.ok(canComplete(t))
  assert.equal(attention(board, t, now).needed, false)
})
