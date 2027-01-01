import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { serve } from '../server/http.ts'
import { assist } from '../server/assist.ts'
import { report as queryTask } from '../server/report.ts'
import { lockedExpectation } from '../server/context.ts'
import { verifyQaEvidence } from '../server/qa-evidence.ts'
import { qaHandoff } from '../server/qa.ts'
import { businessCase, json, observeCase, sha } from './qa.fixture.ts'

test('QA 两类完整报告按独立编号和原字节绑定，计划、版本、范围、声明来源和投影不得互换', () => {
  for (const specimen of [businessCase(), observeCase(), observeCase(true)]) {
    const { input, report, projection } = specimen
    const actual = json(projection)
    const verify = (r: unknown = report, p = actual, patch: object = {}) =>
      verifyQaEvidence(json(r), p, { ...input, ...patch })
    verify()
    for (const patch of [{ externalId: 'SIM-1' }, { attemptId: 'try-2' }, { projectionSha256: projection.meta.sourceSha256 },
      { planSha: 'f'.repeat(64) }, { scope: '' }, { scope: input.scope + ',private-leak' }])
      assert.throws(() => verify(report, actual, patch))
    assert.throws(() => verify(report, Buffer.from(JSON.stringify(projection))))
    assert.throws(() => verify({ ...report, results: [] }))
    assert.throws(() => verify({ ...report, status: 'COMPARISONS_MATCH' }))
    assert.throws(() => verify({ ...report, reference: { ...report.reference, gaps: ['private-version'] } }))
    for (const patch of [{ sourceSha256: 'd'.repeat(64) }, { serviceBuild: 'wrong' }, { owner: 'wrong' },
      { runId: 'try-2' }, { taskId: 'sim-2' }, { observedSha: 'a'.repeat(40) }]) {
      assert.throws(() => verify({ ...report, reference: { ...report.reference, meta: { ...projection.meta, ...patch } } }))
    }
    // Update all hashes and references too: metadata itself must still be checked.
    for (const patch of [{ observedSha: null }, { serviceBuild: null }, { environment: 'PROD' },
      { targetSha: '9'.repeat(40) }, { runId: 'other' }]) {
      const meta = { ...projection.meta, ...patch }
      const changed = json({ ...projection, meta })
      const projectionSha256 = sha(changed)
      const paired = JSON.parse(JSON.stringify(report).replaceAll(input.projectionSha256, projectionSha256))
      paired.reference.meta = meta
      assert.throws(() => verify(paired, changed, { projectionSha256 }))
    }
    assert.throws(() => verifyQaEvidence(Buffer.from('QA 原单 sim-1 / try-1\n待核项...'), actual, input))
    const duplicate = json(report).toString().replace('"reference":', '"reference":{},"reference":')
    assert.throws(() => verifyQaEvidence(Buffer.from(duplicate), actual, input), /重复/)
  }
})

test('完整核对超过 16 项的来源与样本，未选业务组、缺样和计划限定不能混淆', () => {
  const b = businessCase()
  const check = (copy: typeof b.report) => verifyQaEvidence(json(copy), json(b.projection), b.input)
  for (const change of [
    (r: typeof b.report) => r.results[2].checks[6].sources = [b.input.projectionSha256 + '#/observations/0/data/iphone'],
    (r: typeof b.report) => r.results[2].checks[6].sources = [b.input.projectionSha256 + '#/observations/2/data/absent'],
    (r: typeof b.report) => r.results[2].sampleId = 'wrong',
    (r: typeof b.report) => r.notExamined.pop(),
    (r: typeof b.report) => r.results.pop()
  ]) {
    const copy = structuredClone(b.report)
    change(copy)
    assert.throws(() => check(copy))
  }
  const o = observeCase()
  assert.throws(() => verifyQaEvidence(json(o.report), json(o.projection), { ...o.input, scope: 'observe:ended' }))
  const p = observeCase(true)
  assert.throws(() => verifyQaEvidence(json(p.report), json(p.projection), { ...p.input, planSha: undefined }))
})

test('访次范围可换序，双访次原件顺序固定，仅计划访次可声明投影复现状态', () => {
  for (const planned of [true, false]) {
    const reversed = observeCase(planned, ['live', 'ended'], 2)
    assert.throws(() => verifyQaEvidence(json(reversed.report), json(reversed.projection), reversed.input), /双访次/)
    const { report, projection, input } = observeCase(planned, ['ended', 'live'], 2)
    const verify = (projectionReproduced?: boolean) =>
      verifyQaEvidence(json({ ...report, projectionReproduced }), json(projection), { ...input, scope: 'observe:live,ended' })
    verify()
    for (const value of [true, false]) {
      if (planned) verify(value)
      else assert.throws(() => verify(value), /无计划/)
    }
  }
})

async function fixture(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'collab-qa-'))
  const home = join(temp, 'ws')
  const root = join(temp, 'source')
  const exchange = join(home, 'exchange')
  mkdirSync(root)
  let app = await serve(home, 0)
  t.after(async () => {
    await app.close()
    rmSync(temp, { recursive: true, force: true })
  })
  const { input, report, projection } = businessCase()
  writeFileSync(join(root, 'report.json'), json(report))
  writeFileSync(join(root, 'projection.json'), json(projection))
  const args = { root, workspace: { home, exchange }, ...input, from: 'dot', materialVersion: 'v1' }
  const call = (options = {}, reviewed?: string, beforeWrite?: () => void) =>
    qaHandoff(app.url, [reviewed ? 'qa-apply' : 'qa-draft', 'report.json', 'projection.json'],
      { ...args, ...options, reviewed }, async payload => {
        beforeWrite?.()
        return app.service.command(payload)
      })
  const draft = async (options = {}) => {
    const result = await call(options)
    assert.ok('reviewHash' in result && result.reviewHash)
    return result
  }
  const existing = async (options = {}) => {
    const result = await call(options)
    assert.ok('comparison' in result)
    assert.equal(result.action, 'existing')
    assert.equal(result.next, 'stop')
    assert.ok(!('reviewHash' in result))
    assert.doesNotMatch(JSON.stringify(result), /[a-f0-9]{64}|private-|PARTIAL|REVIEW_REQUIRED|\.json|\.bin/)
    return result
  }
  const state = () => app.service.state()
  const current = () => state().tasks.find(t => t.id === 'first')!
  const issue = (data: object) => app.service.command(data)
  const act = (action: string, text?: string) =>
    issue({ op: 'action', id: 'first', version: current().version, action, text })
  const material = (action: string, props: object) =>
    issue({ op: 'material', id: 'first', version: current().version, action, actor: 'muse', ...props })
  const context = { projectId: 'yakusokux-qa', externalId: input.externalId, attemptId: input.attemptId,
    materialVersion: 'v1', round: 1, maxRounds: 2 }
  const original = { id: 'first', from: 'dot', title: 'private-title', body: 'private-body', context }
  return { get app() { return app }, home, state, original, issue, act, material, current, draft, call, existing, exchange, root, report, projection,
    async restart() { await app.close(); app = await serve(home, 0) } }
}

test('草稿不改状态，手写旧单优先接续，已退补按紧邻结果续轮且不能分叉', async t => {
  const { app, state, original, issue, act, current, draft, call, existing, exchange } = await fixture(t)
  let changes = 0
  app.service.on('reconciled', () => { changes++ })
  const before = structuredClone(app.service.trace())
  const proposed = await draft()
  assert.equal(proposed.reportCheck, 'not-provided')
  assert.deepEqual(await draft(), proposed)
  for (const patch of [{ attemptId: 'wrong' }, { materialVersion: 'unknown' }, { scope: 'business:orders' },
    { root: exchange }, { maxRounds: '21' }, { after: 'absent' }]) await assert.rejects(call(patch))
  assert.equal(changes, 0)
  assert.deepEqual(app.service.trace(), before)
  assert.deepEqual(readdirSync(exchange), [])
  await assert.rejects(call({ reportKey: 'X', projectionKey: 'Y' }), /查已有单/)
  issue({ ...original, op: 'create-linked' })
  await assert.rejects(call({}, proposed.reviewHash))
  assert.deepEqual((await existing()).comparison, { status: 'unverified', reason: 'no-pair',
    versionMatches: true, fromMatches: true })
  await assert.rejects(call({ after: 'first' }))
  act('prepare')
  act('sent')
  act('complete', 'private-supplement')
  act('request-supplement', 'private-missing')
  const options = { after: 'first', materialVersion: 'v2' }
  for (const patch of [{ from: 'muse' }, { materialVersion: 'v1' }, { maxRounds: '3' }, { after: 'other' }])
    await assert.rejects(call({ ...options, ...patch }))
  const noLock = await call(options)
  assert.ok('expectation' in noLock)
  assert.equal(noLock.expectation.status, 'not-recorded')
  assert.equal(noLock.context.parentExpectedHash, undefined)
  assert.ok(!('reviewHash' in noLock))
  assert.throws(() => issue({ ...original, op: 'create-linked', id: 'wrong',
    context: { ...noLock.context, parentExpectedHash: 'a'.repeat(64) } }), /原预期/)
  const fresh = { ...options, newReview: true }
  const next = await draft(fresh)
  assert.ok('context' in next)
  assert.equal(next.eligibility, 'unverified')
  assert.equal(next.context?.parentResultHash, current().resultHash)
  assert.equal(next.context?.kind, 'supplement')
  assert.equal(next.context?.round, 2)
  assert.doesNotMatch(JSON.stringify(next), /private-/)
  await assert.rejects(call(options, next.reviewHash), /不能直接应用/)
  await call(fresh, next.reviewHash)
  assert.equal(state().tasks.length, 2)
  await assert.rejects(call(fresh, next.reviewHash))
  assert.equal(state().tasks.length, 2)
  const child = state().tasks.find(t => t.context?.round === 2)!
  issue({ op: 'action', action: 'prepare', id: child.id, version: child.version })
  const prompt = state().tasks.find(t => t.id === child.id)!.prompt
  assert.match(prompt, /逐份回报/)
  assert.doesNotMatch(prompt, /仅补正|parentExpectedHash|private-/)
})

test('换判定不改变独立输入，已签收的轮次只在明确指定上一单后反向续接', async t => {
  const { original, issue, act, current, draft, root, report, call } = await fixture(t)
  const { reviewHash, ...before } = await draft()
  for (const row of report.results) for (const check of row.checks) {
    check.verdict = 'PASS'
    check.reason = '另一个私有判定'
    delete (check as { need?: string }).need
  }
  report.needs = []
  report.status = 'COMPARISONS_MATCH'
  writeFileSync(join(root, 'report.json'), json(report))
  const { reviewHash: revised, ...after } = await draft()
  assert.deepEqual(after, before)
  assert.notEqual(revised, reviewHash)
  issue({ ...original, op: 'create-linked' })
  act('prepare')
  act('sent')
  act('complete', 'private-result')
  act('accept', 'private-basis')
  const existing = await call({ from: 'muse' })
  assert.ok('action' in existing && existing.action === 'existing')
  assert.ok(!('reviewHash' in existing))
  const review = await draft({ from: 'muse', after: current().id })
  assert.ok('context' in review)
  assert.equal(review.context?.parentResultHash, current().resultHash)
  assert.equal(review.context?.kind, 'review')
  assert.equal(review.from, 'muse')
  assert.equal(review.context?.parentExpectedHash, undefined)
  assert.equal(review.eligibility, 'unverified')
  await assert.rejects(call({ from: 'muse', after: current().id, newReview: true }))
})

test('同版补件必须指定已开放的实际缺件，未开放、错来源、重复和中途变化均停止', async t => {
  const { original, issue, act, material, current, draft, call, existing, exchange, report, state,
    root, projection, restart } = await fixture(t)
  const data = Buffer.from('neutral')
  const slot = { version: 's1', source: 'dot', phase: 'actual', key: 'B', state: 'collected' }
  issue({ op: 'pack', ...original, materials: { independent: true, files: [
    { source: 'dot', version: 's1', key: 'A', phase: 'input', data: data.toString('base64'), sha256: sha(data) },
    slot, { ...slot, key: 'C', source: 'muse' }, { ...slot, key: 'D' }
  ] } })
  const options = { supplyTo: 'first', reportKey: 'B' }
  act('prepare')
  act('sent')
  material('read', { key: 'A', text: sha(data) })
  material('expect', { expectation: 'private-expectation', basis: 'private-basis' })
  await assert.rejects(call(options))
  material('release', { text: '本机合成授权' })
  for (const patch of [{ reportKey: 'C' }, { reportKey: 'A' }, { materialVersion: 'v2' },
    { supplyTo: 'wrong' }, { projectionKey: 'B' }, { from: 'muse' }])
    await assert.rejects(call({ ...options, ...patch }))
  const before = await draft(options)
  assert.equal(before.action, 'supply')
  await assert.rejects(call(options, before.reviewHash, () => act('hold', '暂停')), /进度已变化/)
  assert.equal(current().status, 'held')
  act('resume')
  await assert.rejects(call(options, before.reviewHash))
  const updated = await draft(options)
  await call(options, updated.reviewHash)
  assert.equal(current().materials?.files.find(f => f.key === 'B')?.version, 's1')
  assert.deepEqual(readFileSync(join(exchange, 'first.asset-B.bin')), json(report))
  await assert.rejects(call(options))
  await restart()
  const second = { supplyTo: 'first', projectionKey: 'D' }
  const partial = await existing()
  assert.deepEqual(partial.missing, ['C', 'D'])
  assert.equal(partial.comparison.status, 'unverified')
  assert.match(partial.guidance, /--supply-to/)
  const saved = structuredClone(state())
  const extra = { key: 'C', phase: 'actual', source: 'muse', version: 's1',
    data: data.toString('base64'), sha256: sha(data) }
  const generic = (files: object[]) => issue({ op: 'supply', id: 'first', version: current().version, files })
  const wrong = { ...extra, key: 'D', source: 'dot' }
  assert.throws(() => generic([wrong]), /QA 配对/)
  assert.throws(() => generic([extra, wrong]), /QA 配对/)
  assert.deepEqual(state(), saved)
  const other = observeCase()
  writeFileSync(join(root, 'projection.json'), json(other.projection))
  writeFileSync(join(root, 'report.json'), json(other.report))
  await assert.rejects(call({ ...second, ...other.input }), /批次/)
  writeFileSync(join(root, 'projection.json'), json(projection))
  writeFileSync(join(root, 'report.json'), JSON.stringify(report))
  await assert.rejects(call(second), /批次/)
  writeFileSync(join(root, 'report.json'), json(report))
  await assert.rejects(call({ ...options, reportKey: 'D' }), /同类材料/)
  const last = await draft(second)
  await call(second, last.reviewHash)
  assert.deepEqual(readFileSync(join(exchange, 'first.asset-D.bin')), json(projection))
  assert.throws(() => generic([extra, wrong]))
  assert.equal(current().materials?.files.find(f => f.key === 'C')?.state, 'collected')
  generic([extra])
  assert.deepEqual(readFileSync(join(exchange, 'first.asset-C.bin')), data)
  for (const [key, bytes] of [['C', data], ['B', json(report)], ['D', json(projection)]] as const)
    material('read', { key, text: sha(bytes) })
  await restart()
  assert.deepEqual((await existing()).comparison, { status: 'same', basis: 'registered', report: 'same',
    projection: 'same', versionMatches: true, fromMatches: true })
  assert.equal((await existing({ reportKey: 'C', projectionKey: 'D' })).comparison.status, 'unverified')
  assert.doesNotMatch(JSON.stringify(state()), /qaSupply|qaSupplies|"pair"/)
  assert.equal(state().tasks.length, 1)
})


function legacyFile(key: string, bytes: Buffer, phase = 'actual') {
  return { key, source: 'dot', phase, version: 'slot-1', data: bytes.toString('base64'), sha256: sha(bytes) }
}
const missing = (key: string) => ({ key, source: 'dot', phase: 'actual', version: 'slot-1', state: 'missing' })

async function legacy(t: TestContext, files: object[], text = Buffer.from('neutral')) {
  const f = await fixture(t)
  f.issue({ op: 'pack', ...f.original, materials: { independent: true, files: [legacyFile('A', text, 'input'), ...files] } })
  f.act('prepare')
  f.act('sent')
  f.material('read', { key: 'A', text: sha(text) })
  f.material('expect', { expectation: '模拟预期', basis: '独立依据' })
  f.material('release', { text: '合成材料' })
  return f
}

test('分次补件前须有同一来源的另一缺件，拒绝后原单仍可按普通清单补件', async t => {
  const f = await legacy(t, [missing('B'), { ...missing('C'), source: 'muse' }])
  const before = structuredClone(f.state())
  const report = json(f.report), projection = json(f.projection)
  for (const single of [{ reportKey: 'B' }, { projectionKey: 'B' }]) {
    await assert.rejects(f.call({ supplyTo: 'first', ...single }), /同一来源/)
  }
  const batch = { report: sha(report), projection: sha(projection), pairBytes: report.length + projection.length, reportKey: 'B' }
  const payload = { op: 'supply', id: 'first', version: f.current().version, files: [legacyFile('B', report)] }
  assert.throws(() => f.issue({ op: 'qa', revision: before.revision, payload: { ...payload, batch } }), /同一来源/)
  assert.deepEqual(f.state(), before)
  assert.ok(!readdirSync(f.exchange).includes('first.asset-B.bin'))
  await f.restart()
  f.issue({ ...payload, files: [legacyFile('B', Buffer.from('first')), { ...legacyFile('C', Buffer.from('second')), source: 'muse' }] })
  assert.ok(f.current().materials?.actualManifestHash)
})

test('分次补件预留整对容量，超出一字节时不写首件，恰好 16 MiB 时重启后能补齐', async t => {
  const limit = 8 * 1024 * 1024
  const f = await legacy(t, [missing('R'), missing('P')], Buffer.alloc(limit, 65))
  const before = structuredClone(f.state())
  const report = json(f.report), projection = json(f.projection)
  const padded = (extra: number) =>
    Buffer.concat([report, Buffer.alloc(limit + extra - report.length - projection.length, 32)])
  const over = padded(1)
  writeFileSync(join(f.root, 'report.json'), over)
  const first = { supplyTo: 'first', projectionKey: 'P' }
  for (const single of [first, { supplyTo: 'first', reportKey: 'R' }])
    await assert.rejects(f.call(single), /补齐报告和投影/)
  const batch = { report: sha(over), projection: sha(projection), projectionKey: 'P' }
  const apply = (pairBytes?: number) => f.issue({ op: 'qa', revision: before.revision, payload: {
    op: 'supply', id: 'first', version: f.current().version, batch: { ...batch, pairBytes }, files: [legacyFile('P', projection)]
  } })
  assert.throws(() => apply(), /整对材料/)
  assert.throws(() => apply(over.length + projection.length), /补齐报告和投影/)
  assert.deepEqual(f.state(), before)
  assert.ok(!readdirSync(f.exchange).includes('first.asset-P.bin'))
  writeFileSync(join(f.root, 'report.json'), padded(0))
  await f.call(first, (await f.draft(first)).reviewHash)
  await f.restart()
  const second = { supplyTo: 'first', reportKey: 'R' }
  await f.call(second, (await f.draft(second)).reviewHash)
  assert.ok(f.current().materials?.actualManifestHash)
  assert.deepEqual(readFileSync(join(f.exchange, 'first.asset-R.bin')), padded(0))
})

// A second valid business pair for the very same task/run/version. Its
// projection differs by one capture time and all references are consistent.
function alternate() {
  const b = businessCase()
  b.projection.observations[0].capturedAt = b.report.results[0].capturedAt = '2026-06-01T10:01:00Z'
  const projectionSha256 = sha(json(b.projection))
  b.report = JSON.parse(JSON.stringify(b.report).replaceAll(b.input.projectionSha256, projectionSha256))
  b.input.projectionSha256 = projectionSha256
  verifyQaEvidence(json(b.report), json(b.projection), b.input)
  return b
}

for (const role of ['report', 'projection'] as const) for (const via of ['pack', 'supply']) {
  test('旧单先用 ' + via + ' 交 ' + role + '，换有效批次仍拦截，重启后只补正确的另一件', async t => {
    const a = businessCase(), b = alternate()
    const first = legacyFile('K7', json(a[role]))
    const next = role === 'report' ? 'projection' : 'report'
    const f = await legacy(t, [missing('m3'), via === 'pack' ? first : missing('K7')])
    if (via === 'supply') f.issue({ op: 'supply', id: 'first', version: f.current().version, files: [first] })
    await f.restart()
    const one = { supplyTo: 'first', [next + 'Key']: 'm3' }
    const both = { ...one, [role + 'Key']: 'K7' }
    const before = structuredClone(f.state())
    const originals = () => readdirSync(f.exchange).sort().map(name => [name, sha(readFileSync(join(f.exchange, name)))])
    const initial = originals()
    const ok = await f.draft(one)
    assert.ok('slots' in ok)
    assert.deepEqual(ok.verified, ['K7'])
    assert.deepEqual(ok.slots.map(s => s.key), ['m3'])
    const publicText = JSON.stringify([ok, f.state(), f.app.service.trace()])
    for (const secret of [sha(json(a.report)), a.input.projectionSha256, 'private-reason', 'private-sample-'])
      assert.ok(!publicText.includes(secret))
    writeFileSync(join(f.root, 'report.json'), json(b.report))
    writeFileSync(join(f.root, 'projection.json'), json(b.projection))
    for (const selected of [one, both]) {
      const mixed = { ...selected, ...b.input, reportSha256: sha(json(b.report)) }
      await assert.rejects(f.call(mixed), /已交原件/)
      await assert.rejects(f.call(mixed, ok.reviewHash), /已交原件/)
    }
    assert.deepEqual(f.state(), before)
    assert.deepEqual(originals(), initial)
    writeFileSync(join(f.root, 'report.json'), json(a.report))
    writeFileSync(join(f.root, 'projection.json'), json(a.projection))
    const valid = { ...both, reportSha256: sha(json(a.report)) }
    const explicit = await f.draft(valid)
    assert.ok('slots' in explicit)
    assert.deepEqual(explicit.verified, ['K7'])
    assert.equal(explicit.reportCheck, 'matched')
    await assert.rejects(f.call(both, explicit.reviewHash), /草稿已变化/)
    await f.call(valid, explicit.reviewHash)
    assert.equal(f.current().version, before.tasks[0].version + 1)
    assert.deepEqual(f.current().history.at(-1)?.keys, ['m3'])
    assert.deepEqual(readFileSync(join(f.exchange, 'first.asset-K7.bin')), json(a[role]))
    assert.deepEqual(readFileSync(join(f.exchange, 'first.asset-m3.bin')), json(a[next]))
    await assert.rejects(f.call(both))
    assert.equal(f.current().materials?.files.find(s => s.key === 'K7')?.state, 'delivered')
  })
}

test('已交多件不猜角色，显式编号消除同字节歧义，不把无关文件当作配对', async t => {
  const bytes = json(businessCase().report)
  const f = await legacy(t, [legacyFile('Z', bytes), legacyFile('notes', Buffer.from('notes')),
    missing('P'), legacyFile('X', bytes)])
  const one = { supplyTo: 'first', projectionKey: 'P' }
  await assert.rejects(f.call(one), /歧义/)
  await assert.rejects(f.call({ ...one, reportKey: 'notes' }), /不符/)
  const explicit = { ...one, reportKey: 'X' }
  const preview = await f.draft(explicit)
  assert.ok('verified' in preview)
  assert.deepEqual(preview.verified, ['X'])
  await f.call(explicit, preview.reviewHash)
  assert.deepEqual(f.current().history.at(-1)?.keys, ['P'])
})

test('预览或落盘时已交原件丢失、私有原件损坏，禁止用候选文件填补或覆盖', async t => {
  const f = await legacy(t, [legacyFile('K', json(businessCase().report)), missing('P')])
  const options = { supplyTo: 'first', projectionKey: 'P', reportKey: 'K' }
  const preview = await f.draft(options)
  const before = structuredClone(f.current())
  const filename = join(f.exchange, 'first.asset-K.bin')
  rmSync(filename)
  await assert.rejects(f.call(options))
  writeFileSync(filename, json(f.report))
  f.issue({ op: 'scan' })
  const damage = () => {
    const db = new DatabaseSync(join(f.home, 'private', 'tasks.sqlite'))
    try {
      const result = db.prepare('UPDATE assets SET bytes=? WHERE task=? AND name=?').run(Buffer.from('private-changed'), 'first', 'K')
      assert.equal(result.changes, 1)
    } finally { db.close() }
  }
  await assert.rejects(f.call(options, preview.reviewHash, damage), /私有原件/)
  await assert.rejects(f.call(options), /私有原件/)
  assert.deepEqual(f.current(), before)
  assert.deepEqual(readFileSync(filename), json(f.report))
  assert.ok(!readdirSync(f.exchange).includes('first.asset-P.bin'))
})

test('同一对按两键一次补交，落盘复核实际上传的字节和写入范围，拒绝后原单不变', async t => {
  const f = await legacy(t, [missing('P'), missing('R'), missing('notes')])
  const input = businessCase().input
  const options = { root: f.root, workspace: { home: f.home, exchange: f.exchange }, ...input,
    from: 'dot', materialVersion: 'v1', reportSha256: sha(json(f.report)),
    supplyTo: 'first', reportKey: 'R', projectionKey: 'P' }
  // Close the watcher with queued events from the setup publications.
  // The new instance observes only the preview and the subsequent write.
  await f.restart()
  const snapshot = structuredClone(f.state())
  let scans = 0
  f.app.service.on('reconciled', () => { scans++ })
  const ready = await f.draft(options)
  assert.ok('verified' in ready)
  assert.deepEqual(ready.verified, [])
  assert.equal(scans, 0)
  for (const wrong of [legacyFile('P', json(alternate().projection)), legacyFile('notes', json(f.projection))]) {
    await assert.rejects(qaHandoff(f.app.url, ['qa-apply', 'report.json', 'projection.json'],
      { ...options, reviewed: ready.reviewHash }, async command => {
        const payload = (command as { payload: { files: object[] } }).payload
        payload.files[1] = wrong
        return f.app.service.command(command)
      }), /补交字节/)
    assert.deepEqual(f.state(), snapshot)
    assert.ok(!readdirSync(f.exchange).includes('first.asset-R.bin'))
  }
  await f.call(options, ready.reviewHash)
  assert.deepEqual(f.current().history.at(-1)?.keys, ['R', 'P'])
  f.issue({ op: 'supply', id: 'first', version: f.current().version, files: [legacyFile('notes', Buffer.from('ok'))] })
  assert.equal(f.current().materials?.files.at(-1)?.state, 'delivered')
})

async function qaRound(f: Awaited<ReturnType<typeof fixture>>, args: object) {
  const draft = await f.draft(args)
  await f.call(args, draft.reviewHash)
  const id = draft.id
  const step = (op: string, action: string, options: object) => {
    const task = f.state().tasks.find(t => t.id === id)!
    f.issue({ op, action, id, version: task.version, actor: task.to, ...options })
  }
  const act = (action: string, text?: string) => step('action', action, { text })
  const read = (key: string) => step('material', 'read', { key,
    text: sha(readFileSync(join(f.exchange, id + '.asset-' + key + '.bin'))) })
  const open = () => {
    act('prepare')
    act('sent')
    read('brief')
    step('material', 'expect', { expectation: 'what', basis: 'why' })
    step('material', 'release', { text: 'synthetic' })
  }
  return { id, act, open, read }
}

type Pair = ReturnType<typeof observeCase> | ReturnType<typeof businessCase>

async function returnedPair(t: TestContext, first: Pair) {
  const f = await fixture(t)
  const select = (pair: Pair) => {
    for (const key of ['report', 'projection'] as const) writeFileSync(join(f.root, key + '.json'), json(pair[key]))
    return { ...pair.input, reportSha256: sha(json(pair.report)) }
  }
  const parent = await qaRound(f, { ...select(first), maxRounds: '2' })
  const after = { after: parent.id, materialVersion: 'v2' }
  await assert.rejects(f.call({ ...select(first), ...after }))
  parent.open()
  parent.read('projection')
  parent.read('report')
  parent.act('complete', 'private-result')
  parent.act('request-supplement', 'private-reason')
  await f.restart()
  const before = structuredClone(f.app.service.trace())
  const original = before.tasks[0].materials!.expected!.hash
  return async (pair: Pair, scope: string, plan: string) => {
    const args = { ...select(pair), ...after }
    const result = await f.call(args)
    assert.ok('expectation' in result && result.expectation.status === 'locked')
    const changed = scope === 'different' || plan === 'different'
    assert.deepEqual([result.scopeCheck, result.planCheck, result.coverage],
      [scope, plan, changed ? 'changed' : 'unverified'])
    assert.equal(result.context.parentExpectedHash, changed ? undefined : original)
    assert.equal(result.context.parentResultHash, before.tasks[0].resultHash)
    assert.equal(result.next, 'stop')
    assert.ok(!('reviewHash' in result) && !('brief' in result))
    const output = JSON.stringify(result)
    assert.doesNotMatch(output, /private-|PARTIAL|REVIEW_REQUIRED|missingVisits|\.json|\.bin/)
    for (const p of [first, pair]) if ('planSha' in p.input && p.input.planSha)
      assert.ok(!output.includes(p.input.planSha))
    if (changed) {
      assert.ok(!output.includes(original))
      await assert.rejects(f.call(args, 'a'.repeat(64)), /不能直接应用/)
    }
    assert.deepEqual(f.app.service.trace(), before)
  }
}

test('同次退补保留原锁定，扩展范围或只变计划时均不带出原预期引用', async t => {
  const live = observeCase(true, ['live'])
  const check = await returnedPair(t, live)
  await check(live, 'same', 'same')
  await check(observeCase(true, ['ended', 'live'], 2), 'different', 'different')
  await check(observeCase(true, ['live'], 1, '303'), 'same', 'different')
})

test('同一双样本计划补齐缺访不算扩围，绑定计划的增加、移除或变化单独核对', async t => {
  const both = ['ended', 'live']
  const partial = observeCase(true, both)
  const full = observeCase(true, both, 2)
  const check = await returnedPair(t, partial)
  await check(full, 'same', 'same')
  await check(observeCase(true, both, 1, '303'), 'same', 'different')
  await check(observeCase(false, both, 2), 'same', 'different')
  await check(observeCase(true, ['ended']), 'different', 'different')
  const unbound = await returnedPair(t, observeCase(false))
  await unbound(observeCase(false, both, 2), 'same', 'not-bound')
  await unbound(full, 'same', 'different')
})

test('业务组按集合对照，样本变化或仅换序可人工核实，增减组与跨类型不直接引用', async t => {
  const check = await returnedPair(t, businessCase(2, ['mobile', 'orders']))
  await check(businessCase(3, ['orders', 'mobile']), 'same', 'not-bound')
  await check(businessCase(2, ['mobile']), 'different', 'not-bound')
  await check(businessCase(3, ['mobile', 'orders', 'history']), 'different', 'not-bound')
  await check(observeCase(false), 'different', 'not-bound')
})

test('两份同号摘录只对照已验读的最新轮，先前材料和本轮字节、方向及版号分别核对', async t => {
  const f = await fixture(t)
  const a = businessCase(1), b = businessCase(2)
  function select(pair: typeof a, materialVersion = 'v1') {
    const args = { ...pair.input, reportSha256: sha(json(pair.report)), materialVersion }
    for (const name of ['report', 'projection'] as const) writeFileSync(join(f.root, name + '.json'), json(pair[name]))
    return args
  }
  const query = (pair: typeof a, version?: string) => f.existing(select(pair, version))
  const add = (args: object) => qaRound(f, args)
  const first = await add({ ...select(a), maxRounds: '2' })
  const hidden = async (reason: string) => {
    const before = structuredClone(f.app.service.trace())
    const result = await query(a)
    assert.deepEqual(result, await query(b))
    assert.deepEqual(result.comparison, { status: 'unverified', reason, versionMatches: true, fromMatches: true })
    assert.deepEqual(f.app.service.trace(), before)
  }
  await hidden('unreleased')
  first.open()
  await hidden('unread')
  for (const p of [a, b]) {
    for (const keys of [{ reportKey: 'report' }, { reportKey: 'report', projectionKey: 'projection' }])
      await assert.rejects(f.call({ ...select(p), ...keys, supplyTo: first.id }), /没有可补交的缺件/)
  }
  first.read('report')
  await hidden('unread')
  first.read('projection')
  await f.restart()
  const before = structuredClone(f.app.service.trace())
  let scans = 0
  f.app.service.on('reconciled', () => { scans++ })
  const witness = t.mock.method(f.app.service, 'checkQaMaterials')
  assert.equal((await query(a)).comparison.status, 'same')
  const changed = await query(b)
  assert.equal(changed.reportCheck, 'matched')
  assert.deepEqual(changed.comparison, { status: 'different', versionMatches: true, fromMatches: true,
    basis: 'registered', report: 'different', projection: 'different' })
  for (const call of witness.mock.calls)
    assert.deepEqual(Object.keys(call.arguments[0]).sort(), ['id', 'instance', 'mode', 'revision', 'version'])
  assert.equal(witness.mock.calls.length, 2)
  assert.equal(scans, 0)
  assert.deepEqual(f.app.service.trace(), before)
  first.act('complete', 'private-result')
  first.act('request-supplement', 'private-reason')
  const after = { ...select(b, 'v2'), after: first.id }
  const check = await f.call(after)
  assert.ok('expectation' in check && check.expectation.status === 'locked')
  assert.equal(check.coverage, 'unverified')
  assert.equal(check.recipientIdentity, 'unverified')
  assert.ok(!('brief' in check) && !('reviewHash' in check))
  const second = await add({ ...after, newReview: true })
  await assert.rejects(f.call(after), /当前/)
  assert.equal(f.state().tasks.find(t => t.id === second.id)?.context?.parentExpectedHash, undefined)
  const pending = await query(a)
  assert.deepEqual([pending.id, pending.round, pending.maxRounds, pending.materialVersion], [second.id, 2, 2, 'v2'])
  assert.equal(pending.comparison.status, 'unverified')
  assert.equal(pending.comparison.versionMatches, false)
  second.open()
  second.read('projection')
  second.read('report')
  assert.equal((await query(a, 'v2')).comparison.status, 'different')
  assert.equal((await query(b, 'v2')).comparison.status, 'same')
  assert.deepEqual((await query(b, 'v1')).comparison, { status: 'different', versionMatches: false,
    fromMatches: true, basis: 'registered', report: 'same', projection: 'same' })
  const reversed = await f.existing({ ...select(b, 'v2'), from: 'muse' })
  assert.equal(reversed.comparison.fromMatches, false)
  assert.equal(reversed.comparison.status, 'different')
  assert.equal(f.state().tasks.length, 2)
})

for (const withFile of [false, true]) test('已看过原件的接收方只补获准缺项，校验引用并保留原预期 · ' +
  (withFile ? '普通文件单' : '文本单'), async t => {
  const a = businessCase()
  const actual = [legacyFile('Q', json(a.report)), legacyFile('P', json(a.projection))]
  const f = await legacy(t, actual)
  for (const file of actual) f.material('read', { key: file.key, text: file.sha256 })
  f.act('complete', 'private-original-result')
  const args = { after: 'first', materialVersion: 'v2' }
  await assert.rejects(f.call(args))
  f.act('request-supplement', 'private-only-row-2')
  await f.restart()
  const before = structuredClone(f.app.service.trace())
  const disk = () => readdirSync(f.exchange).sort().map(n => [n, sha(readFileSync(join(f.exchange, n)))])
  const files = disk()
  const checked = await f.call(args)
  assert.ok('expectation' in checked)
  assert.equal(checked.action, 'check-return')
  assert.deepEqual([checked.round, checked.materialVersion, checked.context.round, checked.context.materialVersion],
    [1, 'v1', 2, 'v2'])
  assert.equal(checked.next, 'stop')
  assert.equal(checked.authorization, 'unverified')
  assert.equal(checked.eligibility, 'unverified')
  const parent = f.current(), expected = parent.materials!.expected!
  assert.deepEqual(checked.expectation, { status: 'locked', actor: 'muse', at: expected.at })
  assert.equal(checked.context.parentExpectedHash, expected.hash)
  assert.equal(checked.context.parentResultHash, parent.resultHash)
  assert.equal(checked.context.parentId, parent.id)
  assert.equal(checked.context.kind, 'supplement')
  assert.match(checked.guidance, /必要前提、排除条件/)
  assert.ok(!('brief' in checked) && !('reviewHash' in checked) && !('body' in checked))
  const hidden = /private-|模拟预期|独立依据|PARTIAL|REVIEW_REQUIRED|\.json|\.bin/
  assert.doesNotMatch(JSON.stringify(checked), hidden)
  await assert.rejects(f.call(args, 'b'.repeat(64)), /不能直接应用/)
  assert.deepEqual(await f.call(args), checked)
  assert.deepEqual(f.app.service.trace(), before)
  assert.deepEqual(disk(), files)
  // An old client cannot turn the default return check into an independent pack.
  const fresh = { ...args, newReview: true }
  const independent = await f.draft(fresh)
  const guarded = {
    root: f.root, workspace: { home: f.home, exchange: f.exchange }, ...a.input, from: 'dot',
    ...fresh, reviewed: independent.reviewHash
  }
  await assert.rejects(qaHandoff(f.app.url, ['qa-apply', 'report.json', 'projection.json'], guarded, async payload => {
    delete (payload as { newReview?: boolean }).newReview
    return f.issue(payload)
  }), /另行明确选择/)
  assert.deepEqual(disk(), files)
  const other = observeCase()
  writeFileSync(join(f.root, 'report.json'), json(other.report))
  writeFileSync(join(f.root, 'projection.json'), json(other.projection))
  const changed = await f.call({ ...args, ...other.input })
  assert.ok('expectation' in changed && changed.coverage === 'changed' && !('reviewHash' in changed))
  assert.equal(changed.expectation.status, 'locked')
  assert.equal(changed.scopeCheck, 'different')
  assert.equal(changed.context.parentExpectedHash, undefined)
  await f.restart()
  assert.deepEqual(await f.call({ ...args, ...other.input }), changed)
  writeFileSync(join(f.root, 'report.json'), json(a.report))
  writeFileSync(join(f.root, 'projection.json'), json(a.projection))
  assert.deepEqual(await f.call(args), checked)

  const context = checked.context
  const next = { id: 'fix', title: '只补缺项', body: '限第 2 行，只引用先前预期，无法确认就停下。',
    from: 'dot', context, ...(withFile
      ? { op: 'pack', materials: { independent: false, files: [legacyFile('one', Buffer.from('row 2'), 'input')] } }
      : { op: 'create-linked' }) }
  for (const patch of [{ parentId: 'elsewhere' }, { parentResultHash: expected.hash },
    { parentExpectedHash: parent.resultHash }, { parentExpectedHash: parent.materials!.materialHash },
    { kind: 'review' }, { attemptId: 'try-2' }, { round: 1 }, { materialVersion: 'v1' }])
    assert.throws(() => f.issue({ ...next, context: { ...context, ...patch } }))
  assert.throws(() => f.issue({ ...next, from: 'muse' }))
  assert.throws(() => f.issue({ ...next, op: 'pack', materials: { independent: true,
    files: [legacyFile('Z', Buffer.from('neutral'), 'input'), ...actual] } }), /普通补正单/)
  assert.deepEqual(disk(), files)
  f.issue(next)
  await f.restart()
  const child = () => f.state().tasks.find(t => t.id === 'fix')!
  assert.equal(child().status, 'pending')
  assert.equal(child().context!.parentExpectedHash, expected.hash)
  assert.ok(!child().materials?.independent && !child().materials?.expected)
  assert.deepEqual(f.current(), parent)
  assert.deepEqual(f.state().problems, [])
  const published = readdirSync(f.exchange).filter(n => n.startsWith('fix.')).sort()
  assert.deepEqual(published, withFile ? ['fix.asset-one.bin', 'fix.input.json', 'fix.inputs.json'] : ['fix.input.json'])
  const shared = published.map(n => readFileSync(join(f.exchange, n), 'utf8')).join('')
  assert.ok(shared.includes(expected.hash))
  assert.doesNotMatch(shared, /private-|模拟预期|独立依据|PARTIAL|REVIEW_REQUIRED/)
  const exported = queryTask(f.state(), 'export', 'fix', { format: 'markdown' })
  assert.ok('markdown' in exported && exported.markdown.includes(expected.hash))
  assert.doesNotMatch(exported.markdown, /private-|模拟预期|独立依据/)
  f.issue({ op: 'action', id: 'fix', action: 'prepare', version: child().version })
  assert.match(child().prompt, /parentExpectedHash/)
  assert.match(child().prompt, /缺少影响判断的前提/)
  assert.doesNotMatch(child().prompt, /private-|模拟预期|独立依据/)
  assert.equal(f.state().tasks.length, 2)
  const act = (action: string, text?: string) =>
    f.issue({ op: 'action', id: 'fix', version: child().version, action, text })
  act('sent')
  if (withFile) {
    const digest = sha(readFileSync(join(f.exchange, 'fix.asset-one.bin')))
    f.issue({ op: 'material', id: 'fix', version: child().version, action: 'read', actor: 'muse', key: 'one', text: digest })
  }
  act('complete', 'private-correction')
  const receiptStep = (verb: string, input?: string) => assist([verb, 'fix', String(child().version),
    ...(input ? [JSON.stringify({ target: 'dot', dedicated: true, loggedIn: true, idle: true,
      background: true, unchanged: true, input })] : [])], Number(new URL(f.app.url).port))
  const gate = await receiptStep('receipt-gate', 'empty')
  assert.ok(gate && 'prompt' in gate && gate.prompt && gate.next === 'fill-once')
  assert.match(gate.prompt, /排除条件.*缺少决定性前提时停止/)
  assert.doesNotMatch(gate.prompt, /private-|模拟预期|独立依据|first\.input/)
  assert.equal(gate.prompt.includes('fix.inputs.json'), withFile)
  const verified = await receiptStep('receipt-verify', 'matches')
  assert.ok(verified && 'next' in verified && verified.next === 'submit-once')
  await receiptStep('receipt-sent')
  assert.equal(child().status, 'receipt')
  assert.equal(child().receiptDelivery, 'sent')
  // Simulated signer in the temporary workspace. Only a matching receipt
  // completes this round. Reconciliation must leave the returned parent alone.
  writeFileSync(join(f.exchange, 'fix.receipt.json'), json({
    resultHash: child().resultHash, decision: 'accept', reason: '合成核验仅补正第 2 行'
  }), { flag: 'wx' })
  f.issue({ op: 'scan' })
  assert.equal(child().status, 'accepted')
  const accepted = child()
  await f.restart()
  assert.deepEqual(child(), accepted)
  assert.equal(f.state().problems.length, 0)
  assert.deepEqual(f.current(), parent)
})

test('补正前核验退补单、预期、实读材料和原结果，不能用任一旧值自证', async t => {
  const f = await legacy(t, [legacyFile('P', Buffer.from('private-observation'))])
  f.material('read', { key: 'P', text: sha(Buffer.from('private-observation')) })
  f.act('complete', 'test-result')
  f.act('request-supplement', 'private-fix')
  const parent = f.current()
  assert.ok(lockedExpectation(parent))
  for (const change of [
    (p: typeof parent) => { p.materials!.expected!.actor = 'dot' },
    (p: typeof parent) => { p.materials!.expected!.basis = 'modified' },
    (p: typeof parent) => { delete p.materials!.expected },
    (p: typeof parent) => { p.history = p.history.filter(h => h.action !== 'expect') },
    (p: typeof parent) => { p.materials!.files[1].sha256 = 'a'.repeat(64) },
    (p: typeof parent) => { p.result = 'changed' }
  ]) {
    const edited = structuredClone(parent)
    change(edited)
    assert.equal(lockedExpectation(edited), undefined)
  }
  const args = { after: 'first', materialVersion: 'v2' }
  const ready = await f.call(args)
  assert.ok('expectation' in ready && ready.expectation.status === 'locked')
  assert.equal(ready.scopeCheck, 'unverified')
  assert.equal(ready.context.parentExpectedHash, undefined)
  // A legacy file lacking a QA pair can still be checked by an authorized
  // operator. A manually supplied reference must pass the same writer guard.
  const context = { ...ready.context, parentExpectedHash: parent.materials!.expected!.hash }
  const db = new DatabaseSync(join(f.home, 'private', 'tasks.sqlite'))
  try {
    db.prepare("UPDATE tasks SET data=json_set(data,'$.task.materials.expected.basis','private-altered') WHERE id=?").run('first')
  } finally { db.close() }
  const correction = { ...f.original, id: 'second', op: 'create-linked', context }
  assert.throws(() => f.issue(correction), /原预期/)
  await f.restart()
  const unavailable = await f.call(args)
  assert.ok('expectation' in unavailable && unavailable.expectation.status === 'unverified')
  assert.equal(unavailable.context.parentExpectedHash, undefined)
  assert.ok(!('reviewHash' in unavailable))
  assert.equal(f.state().tasks.length, 1)
  assert.ok(!readdirSync(f.exchange).some(n => n.startsWith('second.')))
})

test('未登记的旧单须能按原字节唯一对应，材料名称、重复件和无关附件均不能暗示角色', async t => {
  const a = businessCase()
  const report = json(a.report), projection = json(a.projection)
  for (const extra of [false, true]) {
    const files = [legacyFile('report', projection), legacyFile('projection', report)]
    if (extra) files.push(legacyFile('copy', report), legacyFile('other', Buffer.from('private-other')))
    const f = await legacy(t, files)
    f.material('unreadable', { key: 'report', text: 'private-why' })
    const unknown = await f.existing()
    assert.equal(unknown.comparison.status, 'unverified')
    for (const file of files) f.material('read', { key: file.key, text: file.sha256 })
    const inferred = await f.existing()
    assert.equal(inferred.comparison.status, extra ? 'unverified' : 'same')
    const roles = { reportKey: 'projection', projectionKey: 'report' }
    assert.equal((await f.existing(roles)).comparison.status, 'same')
    assert.equal((await f.existing({ ...roles, reportKey: 'A' })).comparison.status, 'unverified')
    await assert.rejects(f.call({ reportKey: 'projection' }))
    writeFileSync(join(f.root, 'report.json'), JSON.stringify(a.report))
    assert.equal((await f.existing()).comparison.status, 'unverified')
    assert.deepEqual((await f.existing(roles)).comparison, { status: 'different', versionMatches: true,
      fromMatches: true, basis: 'specified', report: 'different', projection: 'same' })
  }
})

test('查证须复核共享副本与私有原件，损坏、暂停和未读不以历史摘要代替，不修复或重发', async t => {
  const a = businessCase()
  const files = [legacyFile('K', json(a.report)), legacyFile('P', json(a.projection))]
  const f = await legacy(t, files)
  const inspect = () => f.app.service.checkQaMaterials({ mode: 'existing', id: 'first',
    revision: f.state().revision, version: f.current().version })
  assert.throws(inspect, /验读/)
  for (const file of files) f.material('read', { key: file.key, text: file.sha256 })
  assert.equal((await f.existing()).comparison.status, 'same')
  const pause = (paused: boolean) => f.issue({ op: 'pause', paused, revision: f.state().revision })
  pause(true)
  assert.equal((await f.existing()).comparison.status, 'unverified')
  pause(false)
  const db = new DatabaseSync(join(f.home, 'private', 'tasks.sqlite'))
  try {
    const update = db.prepare('UPDATE assets SET bytes=? WHERE task=? AND name=?')
    assert.equal(update.run(Buffer.from('private-other'), 'first', 'K').changes, 1)
    assert.equal((await f.existing()).comparison.status, 'unverified')
    assert.equal(update.run(json(a.report), 'first', 'K').changes, 1)
  } finally { db.close() }
  assert.equal((await f.existing()).comparison.status, 'same')
  const path = join(f.exchange, 'first.asset-P.bin')
  rmSync(path)
  assert.throws(inspect, /私有原件|异常/)
  f.issue({ op: 'scan' })
  const task = structuredClone(f.current())
  assert.equal((await f.existing()).comparison.status, 'unverified')
  assert.deepEqual(f.current(), task)
  assert.ok(!readdirSync(f.exchange).includes('first.asset-P.bin'))
})

test('完整报告独立留存摘要能识别单项缺失、判定改写和重新排版，两类报告均按原字节核对', () => {
  for (const a of [businessCase(), observeCase()]) {
    const good = json(a.report)
    const retained = { ...a.input, reportSha256: sha(good) }
    const check = (bytes: Buffer) => verifyQaEvidence(bytes, json(a.projection), retained)
    check(good)
    const removed = structuredClone(a.report)
    removed.results[0].checks.pop()
    const changed = structuredClone(a.report)
    changed.results[0].checks[0].reason = 'private-changed'
    for (const bytes of [json(removed), json(changed), Buffer.from(JSON.stringify(a.report))])
      assert.throws(() => check(bytes), /完整报告原字节/)
    assert.throws(() => verifyQaEvidence(good, json(a.projection), { ...a.input, reportSha256: a.input.projectionSha256 }), /完整报告/)
  }
})
