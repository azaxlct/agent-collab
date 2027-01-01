import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { lockQaStart, qaCommand } from '../server/qa-run.ts'
import { Queue } from '../server/queue.ts'

test('完整账本误配到另一尝试时，扫描前拒绝且释放写锁', t => {
  const base = mkdtempSync(join(tmpdir(), 'qa-mixed-'))
  t.after(() => rmSync(base, { force: true, recursive: true }))
  const original = { projectId: 'yakusokux-qa', externalId: 'T', attemptId: 'R' }
  const queue = new Queue(base, Date.now, undefined, original)
  try {
    queue.command({ op: 'create-linked', id: 'one', from: 'muse', title: '标题', body: '内容',
      context: { ...original, materialVersion: 'v1', round: 1, maxRounds: 2 } }, true)
  } finally { queue.close() }
  assert.throws(() => new Queue(base, Date.now, undefined, { ...original, attemptId: 'R2' }), /任务账本与 QA/)
  const restored = new Queue(base, Date.now, undefined, original)
  try { assert.equal(restored.board(true).tasks[0].id, 'one') } finally { restored.close() }
})

test('Dot 先结束时，预检中的迟到工作进程不能打开队列或误报已封存', async t => {
  const base = mkdtempSync(join(tmpdir(), 'qa-late-'))
  const cwd = process.cwd()
  t.after(() => {
    process.chdir(cwd)
    rmSync(base, { force: true, recursive: true })
  })
  const writer = async () => {}
  const unexpected = async (): Promise<never> => { throw new Error('不能启动') }
  const request = (verb: string) => qaCommand(base, verb, 'T', 'R', {}, unexpected, writer)
  const result = await qaCommand(base, 'start', 'T', 'R', {}, async (cfg, run) => {
    const ended = await request('end')
    assert.ok('archived' in ended && !ended.archived)
    assert.throws(() => lockQaStart(cfg.home, run), /取消启动/)
    assert.ok(!existsSync(cfg.exchange))
    return { ok: false }
  }, writer)
  assert.equal(result.ok, false)
  const recap = await request('recap')
  assert.ok('handoff' in recap && recap.handoff === null && recap.starts === 0)
  await assert.rejects(request('start'), /已结束/)
})
