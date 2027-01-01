import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Queue } from '../server/queue.ts'
import type { Action } from '../shared/model.ts'

const id = 'Case_7'
const fromDot = { from: 'dot', title: '复核方案', body: '核对第二份材料' }

function scenario(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'collab-edges-'))
  let time = Date.UTC(2026, 0, 1)
  const now = () => time
  let q = new Queue(root, now)
  t.after(() => {
    q.close()
    rmSync(root, { recursive: true, force: true })
  })
  const board = () => q.board(true)
  const task = () => {
    const tasks = board().tasks
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].id, id)
    return tasks[0]
  }
  const file = (suffix: string) => join(root, 'exchange', id + '.' + suffix + '.json')
  const put = (suffix: string, fields: object) => writeFileSync(file(suffix), JSON.stringify(fields))
  return {
    board,
    task,
    file,
    put,
    create() {
      q.command({ op: 'create', id, ...fromDot }, true)
    },
    scan() {
      q.scan()
    },
    advance(ms: number) {
      time += ms
    },
    reopen() {
      q.close()
      q = new Queue(root, now)
      q.scan()
    },
    action(action: Action, text?: string, version = task().version) {
      q.command({ op: 'action', action, id, text, version }, true)
    },
    pause(paused: boolean) {
      q.command({ op: 'pause', paused, revision: board().revision }, true)
    }
  }
}

test('同号同题的旧回件不能让另一个工作区建单即签收，已有任务仍能幂等重查', t => {
  const prior = scenario(t)
  prior.create()
  prior.action('prepare')
  prior.action('sent')
  prior.action('complete', '历史交付')
  prior.action('accept', '历史决定')
  const result = readFileSync(prior.file('result'))
  const receipt = readFileSync(prior.file('receipt'))
  for (const via of ['create', 'import']) {
    const f = scenario(t)
    writeFileSync(f.file('result'), result)
    writeFileSync(f.file('receipt'), receipt)
    if (via === 'create') assert.throws(f.create, /同号/)
    else f.put('task', fromDot)
    f.reopen()
    assert.equal(f.board().tasks.length, 0)
    assert.equal(existsSync(f.file('input')), false)
    assert.deepEqual(readFileSync(f.file('result')), result)
    assert.deepEqual(readFileSync(f.file('receipt')), receipt)
    rmSync(f.file('result'))
    f.scan()
    assert.equal(f.board().tasks.length, 0)
    rmSync(f.file('receipt'))
    if (via === 'create') f.create()
    else f.scan()
    assert.equal(f.task().status, 'pending')
    assert.deepEqual(f.board().problems, [])
  }
  prior.reopen()
  prior.create()
  assert.equal(prior.task().status, 'accepted')
})

test('输入发布前发现同号在途回件时，不创建新任务也不读取或改写临时文件', t => {
  for (const key of ['receipt', 'result']) {
    const f = scenario(t)
    const part = f.file(key).replace(/\.json$/, '.part')
    writeFileSync(part, '半份文件')
    assert.throws(f.create, /同号/)
    f.put('task', fromDot)
    f.scan()
    assert.equal(f.board().tasks.length, 0)
    assert.equal(readFileSync(part, 'utf8'), '半份文件')
    assert.equal(existsSync(f.file('input')), false)
  }
})

test('首次发布输入中断后先核旧回件，已发布但尚未记账的输入仍能恢复', t => {
  for (const afterWrite of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), 'collab-publish-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const q = new Queue(root)
    const publish = q.exchange.publish.bind(q.exchange)
    q.exchange.publish = (name, body) => {
      if (afterWrite) publish(name, body)
      throw new Error('模拟中断')
    }
    let original
    try {
      q.command({ op: 'create', id, ...fromDot }, true)
      original = q.board(true).tasks[0]
    } finally { q.close() }
    writeFileSync(original.resultFile, JSON.stringify({ inputHash: original.inputHash, result: '同号回件' }))
    const restored = new Queue(root)
    try {
      restored.scan()
      const board = restored.board(true)
      assert.equal(board.tasks[0].status, afterWrite ? 'receipt' : 'pending')
      assert.equal(existsSync(original.inputFile), afterWrite)
      assert.equal(board.problems.length, afterWrite ? 0 : 1)
      if (!afterWrite) {
        rmSync(original.resultFile)
        restored.scan()
        assert.ok(existsSync(original.inputFile))
        assert.deepEqual(restored.board(true).problems, [])
      }
    } finally { restored.close() }
  }
})

test('个人暂停期间先收取结果和签收文件，重启和解除全局暂停均不能替代本人继续', (t) => {
  const f = scenario(t)
  f.create()
  f.action('prepare')
  f.action('sent')
  f.action('hold', '已有草稿')
  f.pause(true)
  f.put('result', { inputHash: f.task().inputHash, result: '资料完整' })
  f.scan()
  assert.equal(f.task().result, '资料完整')
  assert.ok(f.task().resultHash)
  f.put('receipt', { resultHash: f.task().resultHash, decision: 'accept', reason: '复核通过' })
  f.advance(3_600_000)
  f.reopen()
  assert.equal(f.board().paused, true)
  assert.equal(f.task().status, 'held')
  assert.equal(f.task().reason, '已有草稿')
  assert.equal(f.task().prompt, '')
  assert.throws(() => f.action('resume'))
  f.pause(false)
  assert.equal(f.task().status, 'held')
  f.action('resume')
  assert.equal(f.task().status, 'accepted')
  assert.equal(f.task().reason, '复核通过')
  assert.equal(f.task().prompt, '')
  assert.deepEqual(f.board().problems, [])
  const finished = f.task()
  f.reopen()
  f.scan()
  assert.deepEqual(f.task(), finished)
})

test('投递结果不明时暂停，恢复只回到待核对，不允许重新发出', (t) => {
  const f = scenario(t)
  f.create()
  f.action('prepare')
  const oldVersion = f.task().version
  f.action('hold', '对话已被占用')
  f.reopen()
  assert.throws(() => f.action('resume', undefined, oldVersion))
  assert.equal(f.task().status, 'held')
  f.action('resume')
  assert.equal(f.task().status, 'review')
  assert.throws(() => f.action('prepare'))
  assert.throws(() => f.action('reset', ' '))
  assert.equal(f.task().status, 'review')
  f.put('result', { inputHash: f.task().inputHash, result: '已在对方处理完毕' })
  f.reopen()
  assert.equal(f.task().status, 'receipt')
  assert.throws(() => f.action('reset', '旧页面的未发判断'))
})

test('暂停期间拒绝错误类型的签收决定，修正为拒收后仍需手动继续', (t) => {
  const f = scenario(t)
  f.create()
  f.action('hold', '暂时占用')
  f.put('result', { inputHash: f.task().inputHash, result: '缺失一项' })
  f.scan()
  const before = f.task()
  const receipt = { resultHash: before.resultHash, reason: '未交齐' }
  f.put('receipt', { ...receipt, decision: ['accept'] })
  f.scan()
  assert.ok(f.board().problems.some((p) => p.file === id + '.receipt.json'))
  assert.throws(() => f.action('resume'))
  assert.deepEqual(f.task(), before)
  f.put('receipt', { ...receipt, decision: 'reject' })
  f.scan()
  assert.equal(f.task().status, 'held')
  f.action('resume')
  assert.equal(f.task().status, 'rejected')
  assert.equal(f.task().reason, receipt.reason)
  assert.deepEqual(f.board().problems, [])
})

test('暂停期间的决定跨重启保留，删除或替换原件都不得静默改判', (t) => {
  const f = scenario(t)
  f.create()
  f.action('hold', '目标会话占用')
  f.put('result', { inputHash: f.task().inputHash, result: '原件' })
  f.scan()
  const first = { resultHash: f.task().resultHash, decision: 'reject', reason: '缺件' }
  f.put('receipt', first)
  f.scan()
  rmSync(f.file('receipt'))
  f.reopen()
  assert.throws(() => f.action('resume'))
  f.put('receipt', { ...first, decision: 'accept' })
  assert.throws(() => f.action('resume'))
  assert.equal(f.task().status, 'held')
  f.put('receipt', first)
  f.action('resume')
  assert.equal(f.task().status, 'rejected')
})

test('隔离时钟推进一小时，重启后保留待办、草稿、投递未知与等待结果的原编号和进度', (t) => {
  for (const status of ['pending', 'held', 'review', 'sent']) {
    const f = scenario(t)
    f.create()
    if (status === 'held') f.action('hold', '用户有未发草稿')
    if (status === 'review' || status === 'sent') f.action('prepare')
    if (status === 'sent') f.action('sent')
    const before = f.task()
    f.advance(3_600_000)
    f.reopen()
    assert.equal(f.task().status, status)
    assert.deepEqual(f.task(), before)
    if (status !== 'pending') assert.throws(() => f.action('prepare'))
  }
})

test('到期前暂停的未知投递保留逾期提示，迟到原件不触发重派', (t) => {
  const f = scenario(t)
  f.create()
  f.action('prepare')
  f.action('hold', '目标会话已切换')
  f.advance(86_400_000 - 1)
  f.reopen()
  assert.equal(f.task().status, 'held')
  f.advance(1)
  f.put('result', { inputHash: f.task().inputHash, result: '迟来的回传' })
  f.scan()
  assert.equal(f.task().status, 'expired')
  assert.match(f.task().reason, /发送|重发/)
  assert.equal(f.task().prompt, '')
  assert.throws(() => f.action('resume'))
  f.create()
  assert.equal(f.task().status, 'expired')
  assert.equal(JSON.parse(readFileSync(f.file('result'), 'utf8')).result, '迟来的回传')
})

test('共享区缺失保留原号和暂停状态，目录与半写文件恢复后只接收一次结果', (t) => {
  const f = scenario(t)
  f.create()
  f.action('hold', '用户正在工作')
  const before = f.task()
  const dir = f.board().folder
  renameSync(dir, dir + '-offline')
  f.scan()
  assert.ok(f.board().problems.length)
  assert.throws(() => f.action('resume'))
  assert.deepEqual(f.task(), before)
  renameSync(dir + '-offline', dir)
  writeFileSync(f.file('result'), '{"inputHash":')
  f.scan()
  assert.equal(f.task().result, null)
  assert.ok(f.board().problems.length)
  f.put('result', { inputHash: before.inputHash, result: '恢复后的答案' })
  f.scan()
  assert.deepEqual(f.board().problems, [])
  assert.equal(f.task().status, 'held')
  assert.equal(f.task().reason, before.reason)
  f.action('resume')
  assert.equal(f.task().status, 'receipt')
  assert.equal(f.task().result, '恢复后的答案')
  const once = f.task()
  f.scan()
  assert.deepEqual(f.task(), once)
})

test('大小写近似编号出现冲突时，待核对的原任务不展示投递指令', (t) => {
  const f = scenario(t)
  f.create()
  f.action('prepare')
  const original = f.task()
  assert.ok(original.prompt)
  const alias = join(f.board().folder, id.toLowerCase() + '.task.json')
  writeFileSync(alias, JSON.stringify({ ...fromDot, body: '不属于原任务' }))
  f.scan()
  assert.ok(f.board().problems.length)
  assert.equal(f.task().prompt, '')
  assert.throws(() => f.action('sent'))
  rmSync(alias)
  f.scan()
  assert.deepEqual(f.board().problems, [])
  assert.deepEqual(f.task(), original)
})

test('结果已写入但发布确认中断，重启先核对原件，不能覆盖冲突或重复登记', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'collab-publish-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'exchange', id + '.result.json')
  const q = new Queue(root)
  let version: number
  try {
    q.command({ op: 'create', id, ...fromDot }, true)
    q.command({ op: 'action', action: 'prepare', id, version: q.board(true).tasks[0].version }, true)
    const publish = q.exchange.publish.bind(q.exchange)
    q.exchange.publish = (name, value) => {
      publish(name, value)
      if (name === id + '.result.json') throw new Error('模拟写入成功后未能确认')
    }
    q.command(
      {
        op: 'action',
        action: 'complete',
        id,
        text: '原始结果',
        version: q.board(true).tasks[0].version
      },
      true
    )
    const board = q.board(true)
    assert.equal(board.tasks[0].status, 'receipt')
    assert.equal(board.problems[0].file, id + '.result.json')
    version = board.tasks[0].version
  } finally {
    q.close()
  }
  const original = readFileSync(file, 'utf8')
  assert.equal(JSON.parse(original).result, '原始结果')
  const conflict = JSON.stringify({ ...JSON.parse(original), result: '不同结果' })
  writeFileSync(file, conflict)
  const restored = new Queue(root)
  try {
    restored.scan()
    assert.equal(restored.board(true).problems[0].file, id + '.result.json')
    assert.equal(restored.board(true).tasks[0].result, '原始结果')
    assert.throws(() =>
      restored.command({ op: 'action', action: 'accept', id, text: '已核对', version }, true)
    )
    assert.equal(readFileSync(file, 'utf8'), conflict)
    writeFileSync(file, original)
    restored.scan()
    restored.scan()
    const board = restored.board(true)
    assert.deepEqual(board.problems, [])
    assert.equal(board.tasks[0].version, version)
    assert.equal(board.tasks[0].status, 'receipt')
    assert.equal(readFileSync(file, 'utf8'), original)
  } finally {
    restored.close()
  }
})

test('中继仍在但任务库为空时拒绝重建，恢复原库后保留待核对', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'collab-empty-db-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const db = join(root, 'private', 'tasks.sqlite')
  const q = new Queue(root)
  try {
    writeFileSync(join(root, 'exchange', id + '.task.json'), JSON.stringify(fromDot))
    q.scan()
    q.command({ op: 'action', action: 'prepare', id, version: q.board(true).tasks[0].version }, true)
    assert.equal(q.board(true).tasks[0].status, 'review')
  } finally {
    q.close()
  }
  renameSync(db, db + '.saved')
  writeFileSync(db, '')
  // 不完整恢复不能把已有投递意图的共享原件重新导入为待办。
  assert.throws(() => new Queue(root).close())
  rmSync(db)
  renameSync(db + '.saved', db)
  const restored = new Queue(root)
  try {
    restored.scan()
    const tasks = restored.board(true).tasks
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].id, id)
    assert.equal(tasks[0].status, 'review')
  } finally {
    restored.close()
  }
})

test('工作区整体移动后只能生成新位置的取件路径，游离的旧输入不重新导入', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'collab-move-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const source = join(root, 'before')
  const target = join(root, 'after')
  const q = new Queue(source)
  try {
    q.command({ op: 'create', id, ...fromDot }, true)
    q.command({ op: 'action', action: 'prepare', version: 1, id }, true)
  } finally {
    q.close()
  }
  renameSync(source, target)
  const recovered = new Queue(target)
  try {
    const dir = join(target, 'exchange')
    writeFileSync(join(dir, 'orphan.task.json'), JSON.stringify(fromDot))
    writeFileSync(join(dir, 'orphan.input.json'), '{}')
    recovered.scan()
    const { tasks, problems } = recovered.board(true)
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].status, 'review')
    assert.equal(tasks[0].inputFile, join(dir, id + '.input.json'))
    assert.ok(tasks[0].prompt.includes(dir) && !tasks[0].prompt.includes(source))
    assert.ok(problems.some((p) => p.file === 'orphan.task.json'))
  } finally {
    recovered.close()
  }
})
