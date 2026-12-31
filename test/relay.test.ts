import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { Relay } from '../server/relay.ts'

const ttl = 30 * 86_400_000
const input = 'a'.repeat(64)
const result = 'b'.repeat(64)

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-collab-relay-'))
  const path = join(dir, 'ledger.sqlite')
  let time = Date.UTC(2026, 0, 1)
  const now = () => time
  let relay = new Relay(path, now)
  const ledgerId = relay.ledgerId
  t.after(() => {
    relay.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    dir,
    path,
    now,
    ledgerId,
    get relay() {
      return relay
    },
    advance(ms: number) {
      time += ms
    },
    reopen() {
      relay.close()
      relay = new Relay(path, now, ledgerId)
      assert.equal(relay.ledgerId, ledgerId)
    },
    // 直接检查底层记录，避免只比对适配层返回的任务号而漏掉额外投递。
    records() {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db.prepare('SELECT id, state, result, receipt_id FROM requests ORDER BY idem').all()
      } finally {
        db.close()
      }
    }
  }
}

test('已确认的任务重开一小时后仍保留原号和处理状态', (t) => {
  const f = fixture(t)
  const id = f.relay.ensure('task_01', 'dot', input)
  f.relay.acknowledge(id, 'muse')
  f.advance(3_600_000)
  f.reopen()
  assert.equal(f.relay.ensure('task_01', 'dot', input), id)
  f.relay.acknowledge(id, 'muse')
  assert.deepEqual(
    f.records().map((r) => [r.id, r.state]),
    [[id, 'acknowledged']]
  )
})

test('指定账本时拒绝错误身份和缺失路径，不创建替代数据库', (t) => {
  const f = fixture(t)
  const id = f.relay.ensure('original', 'muse', input)
  const other = new Relay(join(f.dir, 'other.sqlite'), f.now)
  const wrongId = other.ledgerId
  other.close()
  const missing = join(f.dir, 'missing.sqlite')
  assert.throws(() => new Relay(f.path, f.now, wrongId), /Ledger identity mismatch/)
  assert.throws(() => new Relay(missing, f.now, f.ledgerId), /cannot be opened/)
  assert.equal(existsSync(missing), false)
  f.reopen()
  assert.equal(f.relay.ensure('original', 'muse', input), id)
})

test('同号异向、输入被替换、发件方代收均被阻止，不新增或改变原任务', (t) => {
  const f = fixture(t)
  const id = f.relay.ensure('case-2', 'muse', input)
  assert.throws(() => f.relay.ensure('case-2', 'dot', input), /方向不一致/)
  assert.throws(() => f.relay.ensure('case-2', 'muse', result), /摘要不一致/)
  assert.throws(() => f.relay.acknowledge(id, 'muse'), /方向不一致/)
  assert.throws(() => f.relay.reply(id, 'muse', result), /方向不一致/)
  assert.deepEqual(
    f.records().map((r) => [r.id, r.state]),
    [[id, 'pending']]
  )
})

test('原回执可重试，冲突结果不能覆盖，满三十天不生成第二份工作', (t) => {
  const f = fixture(t)
  const id = f.relay.ensure('closed', 'muse', input)
  f.relay.acknowledge(id, 'dot')
  f.relay.reply(id, 'dot', result)
  const first = f.records()
  assert.equal(first.length, 1)
  assert.equal(first[0].state, 'completed')
  assert.ok(first[0].receipt_id)
  assert.equal(first[0].result, result)
  f.advance(ttl)
  f.reopen()
  assert.equal(f.relay.ensure('closed', 'muse', input), id)
  f.relay.acknowledge(id, 'dot')
  f.relay.reply(id, 'dot', result)
  assert.throws(() => f.relay.reply(id, 'dot', input), { code: 'reply_conflict' })
  assert.throws(() => f.relay.cancel(id, 'muse'), /已有结果/)
  assert.deepEqual(f.records(), first)
})

test('到期边界阻止重新投递和迟到回复，过期记录仍在', (t) => {
  const f = fixture(t)
  const id = f.relay.ensure('pending', 'dot', input)
  f.advance(ttl - 1)
  assert.equal(f.relay.ensure('pending', 'dot', input), id)
  f.advance(1)
  f.reopen()
  assert.throws(() => f.relay.ensure('pending', 'dot', input), /过期/)
  assert.throws(() => f.relay.acknowledge(id, 'muse'), /过期/)
  assert.throws(() => f.relay.reply(id, 'muse', result), /过期/)
  f.relay.cancel(id, 'dot')
  f.relay.cancel(id, 'dot')
  assert.deepEqual(
    f.records().map((r) => [r.id, r.state, r.receipt_id]),
    [[id, 'expired', null]]
  )
})

test('仅原发起方能撤销，待收和已收请求可跨重启重复撤销，不能重投', (t) => {
  const f = fixture(t)
  const first = f.relay.ensure('one', 'dot', input)
  const second = f.relay.ensure('two', 'muse', input)
  f.relay.acknowledge(second, 'dot')
  assert.throws(() => f.relay.cancel(first, 'muse'), /方向不一致/)
  assert.deepEqual(
    f.records().map((r) => r.state),
    ['pending', 'acknowledged']
  )
  f.relay.cancel(first, 'dot')
  f.relay.cancel(second, 'muse')
  f.advance(ttl)
  f.reopen()
  f.relay.cancel(first, 'dot')
  f.relay.cancel(second, 'muse')
  assert.throws(() => f.relay.cancel(second, 'dot'), /方向不一致/)
  assert.throws(() => f.relay.ensure('one', 'dot', input), /撤销/)
  assert.throws(() => f.relay.reply(second, 'dot', result), /撤销/)
  assert.deepEqual(
    f.records().map((r) => [r.id, r.state]),
    [
      [first, 'cancelled'],
      [second, 'cancelled']
    ]
  )
})

test('触发每分钟上限时提示手动复核时间，原号重试与反向收件不受影响', (t) => {
  const f = fixture(t)
  const first = f.relay.ensure('rate_0', 'dot', input)
  for (let i = 1; i < 30; i++) f.relay.ensure('rate_' + i, 'dot', input)
  f.advance(48_000)
  assert.throws(() => f.relay.ensure('rate_30', 'dot', input), /12 秒后重新核对/)
  assert.equal(f.relay.ensure('rate_0', 'dot', input), first)
  f.relay.ensure('reverse', 'muse', input)
  assert.equal(f.records().length, 31)
  f.advance(12_000)
  f.relay.ensure('rate_30', 'dot', input)
  assert.equal(f.records().length, 32)
})

test('真实中继满 100 条在途时保留旧单，重复撤销同一条只释放一个名额', (t) => {
  const f = fixture(t)
  const first = f.relay.ensure('capacity_0', 'dot', input)
  f.relay.acknowledge(first, 'muse')
  for (let i = 1; i < 100; i++) {
    if (i % 30 === 0) f.advance(60_000)
    f.relay.ensure('capacity_' + i, 'dot', input)
  }
  assert.throws(() => f.relay.ensure('next', 'dot', input), /100 条在途/)
  f.relay.cancel(first, 'dot')
  f.relay.cancel(first, 'dot')
  f.relay.ensure('next', 'dot', input)
  assert.throws(() => f.relay.ensure('another', 'dot', input), /100 条在途/)
  const rows = f.records()
  assert.equal(rows.length, 101)
  assert.equal(rows.filter((r) => r.state === 'pending').length, 100)
  assert.equal(rows.find((r) => r.id === first)?.state, 'cancelled')
})
