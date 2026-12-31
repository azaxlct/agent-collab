import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { Queue } from '../server/queue.ts'
import { serve } from '../server/http.ts'
import { Service } from '../server/service.ts'
import type { Board } from '../shared/model.ts'

const home = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-collab-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const draft = {
  op: 'create',
  id: 'Talk-1',
  from: 'dot',
  title: '核验 ☁',
  body: '只读文本，不执行其他操作。'
}
const command = (q: Queue, action: string, text?: string, version?: number) => {
  const item = q.board(true).tasks[0]
  q.command({ op: 'action', id: item.id, action, text, version: version ?? item.version }, true)
}
function dispose(q: Queue, work: () => void) {
  try {
    work()
  } finally {
    q.close()
  }
}

test('新任务避免使用 Windows 保留设备名，保留含同样字母的普通编号', (t) => {
  const q = new Queue(home(t))
  dispose(q, () => {
    for (const id of ['cOn', 'Prn', 'NUL', 'aux', 'COM1', 'com9', 'LPT1', 'lpt9'])
      assert.throws(() => q.command({ ...draft, id }, true), /保留设备名/)
    assert.deepEqual(q.board(true).tasks, [])
    assert.deepEqual(q.exchange.list(), [])
    for (const id of ['CON-1', 'job_AUX', 'com10'])
      q.command({ ...draft, id }, true)
    assert.equal(q.board(true).tasks.length, 3)
    assert.deepEqual(q.board(true).problems, [])
  })
})

test('双向文件交接与绑定原件的签收，重复入站不改编号或终态', (t) => {
  const dir = home(t)
  for (const role of ['dot', 'muse']) {
    const id = 'in-' + role
    const q = new Queue(dir)
    dispose(q, () => {
      const file = (ext: string) => join(dir, 'exchange', id + '.' + ext + '.json')
      const write = (ext: string, value: unknown) => writeFileSync(file(ext), JSON.stringify(value))
      const get = () => q.board(true).tasks.find((x) => x.id === id)!
      write('task', { from: role, title: '方向测试', body: '仅供检查 🧭' })
      q.scan()
      assert.equal(get().to, role === 'dot' ? 'muse' : 'dot')
      const snapshot = JSON.parse(readFileSync(file('input'), 'utf8'))
      assert.equal(snapshot.body, '仅供检查 🧭')
      write('result', { inputHash: 'wrong', result: '错误版本' })
      q.scan()
      assert.equal(get().status, 'pending')
      assert.equal(q.board(true).problems.length, 1)
      write('result', { inputHash: snapshot.inputHash, result: '正确版本' })
      q.scan()
      assert.equal(get().status, 'receipt')
      write('receipt', { resultHash: 'early', decision: 'accept', reason: '错误版本' })
      q.scan()
      assert.equal(get().status, 'receipt')
      write('receipt', { resultHash: get().resultHash, decision: 'accept', reason: '原件一致' })
      q.scan()
      const done = get()
      assert.equal(done.status, 'accepted')
      q.scan()
      assert.deepEqual(get(), done)
      assert.equal(q.board(true).problems.length, 0)
    })
  }
  const r = new Queue(dir)
  dispose(r, () => {
    r.scan()
    assert.deepEqual(
      r.board(true).tasks.map((t) => t.status),
      ['accepted', 'accepted']
    )
  })
})

test('登记后停止，恢复不重复发送，核实未发与拒收均须说明理由', (t) => {
  const dir = home(t)
  let q = new Queue(dir)
  dispose(q, () => {
    q.command(draft, true)
    assert.throws(() => new Queue(dir), /已在使用/)
    q.command(draft, true)
    assert.throws(() => q.command({ ...draft, from: 'muse' }, true), /编号已存在/)
    assert.equal(q.board(true).tasks.length, 1)
    const a = q.board(true).tasks[0]
    command(q, 'prepare')
    assert.equal(q.board(true).tasks[0].status, 'review')
    assert.throws(() => command(q, 'prepare', undefined, a.version), /更新/)
  })
  q = new Queue(dir)
  dispose(q, () => {
    q.scan()
    assert.equal(q.board(true).tasks[0].status, 'review')
    assert.throws(() => command(q, 'prepare'))
    assert.throws(() => command(q, 'reset', '  '))
    command(q, 'reset', '已核实从未发出')
    command(q, 'prepare')
    assert.ok(!q.board(true).tasks[0].prompt.includes(draft.body))
    command(q, 'sent')
    command(q, 'complete', '还缺一页')
    assert.throws(() => command(q, 'reject', ''))
    command(q, 'reject', '缺少指定页')
    const last = q.board(true).tasks[0]
    assert.equal(last.status, 'rejected')
    assert.equal(JSON.parse(readFileSync(last.resultFile, 'utf8')).result, '还缺一页')
    assert.throws(() => command(q, 'prepare'))
  })
})

test('原生事件监听覆盖启动前、运行中发布、停机期间写回和重开', async (t) => {
  const dir = home(t)
  const s = new Service(dir)
  const file = (name: string) => join(dir, 'exchange', name)
  const task = JSON.stringify({ from: 'muse', title: '交接', body: '第一阶段' })
  writeFileSync(file('old.task.json'), task)
  writeFileSync(file('new.task.json.part'), task.slice(0, 6))
  try {
    const starting = s.start()
    writeFileSync(file('during.task.json'), task)
    await starting
    assert.deepEqual(
      s.state().tasks.map((t) => t.id).sort(),
      ['during', 'old']
    )
    assert.equal(s.state().listening, true)
    const event = once(s, 'change', { signal: AbortSignal.timeout(4000) })
    writeFileSync(file('new.task.json.part'), task)
    renameSync(file('new.task.json.part'), file('new.task.json'))
    await event
    const b = s.state()
    assert.equal(b.tasks.length, 3)
    const entry = b.tasks.find((t) => t.id === 'new')!
    s.command({ op: 'action', action: 'prepare', id: 'new', version: entry.version })
  } finally {
    await s.close()
  }
  const { inputHash } = JSON.parse(readFileSync(file('new.input.json'), 'utf8'))
  writeFileSync(file('new.result.json'), JSON.stringify({ inputHash, result: '完成' }))
  const reopened = new Service(dir)
  try {
    await reopened.start()
    const first = reopened.state()
    assert.equal(first.tasks.find((t) => t.id === 'new')!.status, 'receipt')
    assert.deepEqual(reopened.command({ op: 'scan' }), first)
  } finally {
    await reopened.close()
  }
})

test('工作台只允许同源写操作，事件只携带刷新信号，暂停拦截多窗口提交', async (t) => {
  const app = await serve(home(t), 0)
  const url = app.url
  const headers = { Origin: url, 'X-Collab': 'local', 'Content-Type': 'application/json' }
  const post = (data: unknown, h: Record<string, string> = headers) =>
    fetch(url + '/api/command', { method: 'POST', body: JSON.stringify(data), headers: h })
  const body = async (r: Response) => (await r.json()) as Board
  try {
    const sse = await fetch(url + '/api/events', { signal: AbortSignal.timeout(5500) })
    const reader = sse.body!.getReader()
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: refresh\n\n')
    assert.equal((await post(draft, { ...headers, Origin: 'https://example.org' })).status, 403)
    assert.equal((await post(draft, { Origin: url })).status, 403)
    assert.equal((await post({ ...draft, id: '../x' })).status, 400)
    assert.equal((await post({ ...draft, title: '\0' })).status, 400)
    const created = await body(await post(draft))
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: refresh\n\n')
    const a = { op: 'action', action: 'prepare', version: created.tasks[0].version, id: draft.id }
    const pause = { op: 'pause', paused: true, revision: created.revision }
    const paused = await body(await post(pause))
    assert.ok(paused.paused)
    assert.equal((await post(pause)).status, 409)
    assert.equal((await post(a)).status, 409)
    await post({ ...pause, paused: false, revision: paused.revision })
    const attempts = await Promise.all([post(a), post(a)])
    assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 409])
    assert.equal((await body(await fetch(url + '/api/state'))).tasks[0].status, 'review')
    await reader.cancel()
  } finally {
    await app.close()
  }
})
