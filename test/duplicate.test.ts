import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Invalid, parse } from '../server/protocol.ts'
import { Queue } from '../server/queue.ts'

test('拒绝重复的投件与结果字段，含转义后相同的键和相同值', () => {
  const task = ['from', 'title', 'body']
  const result = ['inputHash', 'result']
  assert.throws(() => parse('{"from":"dot","from":"muse","title":"T","body":"B"}', task), /重复/)
  assert.throws(() => parse('{"from":"dot","title":"T","body":"B","b\\u006fdy":"B"}', task), /重复/)
  assert.throws(() => parse('{"inputHash":"h","res\\u0075lt":"错","result":"对"}', result), /重复/)
})

test('允许唯一的转义键，正文中的引号、反斜线、冒号和仿字段不算重复', () => {
  const body = '正文 "body":"A" 和 \\"body\\": "B"\n{"decision":"reject","decision":"accept"}\\'
  const raw = JSON.stringify({ body, title: '标题 : "😀"', from: 'muse' }, null, 2)
    .replace('"body"', '"b\\u006fdy"')
    .replace('"标题', '"\\u6807题')
  assert.deepEqual(parse(raw, ['from', 'title', 'body']), { body, title: '标题 : "😀"', from: 'muse' })
})

test('签收内容必须是平铺的文本字段，拒绝嵌套对象和数组', () => {
  for (const decision of [{ decision: 'accept' }, ['accept'], null, true, 1]) {
    const file = JSON.stringify({ resultHash: 'h', decision, reason: '核对' })
    assert.throws(() => parse(file, ['decision', 'resultHash', 'reason']), Invalid)
  }
})

test('签收决定冲突时保留待签收，纠正原件后才能按实际决定归档', () => {
  const root = mkdtempSync(join(tmpdir(), 'collab-dupe-'))
  const queue = new Queue(root)
  try {
    queue.command({ op: 'create', id: 'One', title: '复核', body: '缺页', from: 'dot' }, true)
    const current = () => queue.board(true).tasks[0]
    const result = { inputHash: current().inputHash, result: '仅第一页' }
    writeFileSync(current().resultFile, JSON.stringify(result))
    queue.scan()
    const before = current()
    assert.equal(before.status, 'receipt')
    const path = join(root, 'exchange', 'One.receipt.json')
    const receipt = JSON.stringify({ resultHash: before.resultHash, decision: 'reject', reason: '缺页' })
    for (const key of ['decision', 'decis\\u0069on']) {
      writeFileSync(path, receipt.slice(0, -1) + ',"' + key + '":"accept"}')
      queue.scan()
      assert.deepEqual(current(), before)
      assert.match(queue.board(true).problems[0].reason, /重复/)
    }
    writeFileSync(path, receipt)
    queue.scan()
    assert.equal(current().status, 'rejected')
    assert.deepEqual(queue.board(true).problems, [])
  } finally {
    queue.close()
    rmSync(root, { recursive: true, force: true })
  }
})
