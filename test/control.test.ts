import assert from 'node:assert/strict'
import { execa, execaNode } from 'execa'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve, relative } from 'node:path'
import { createInterface } from 'node:readline'
import test, { type TestContext } from 'node:test'
import { clientChecks } from '../server/clients.ts'
import { serve } from '../server/http.ts'
import { observeCase, json, sha } from './qa.fixture.ts'

// Never inherit a real notification destination in isolated CLI tests.
delete process.env.COLLAB_BARK_REPO
delete process.env.COLLAB_BLOCKED_AFTER

const ready = { open: true, loggedIn: true, dedicated: true, background: true, idle: true, empty: true }
const observations = (checkedAt = Date.now()) => JSON.stringify({ checkedAt, dot: ready, muse: ready })

test('两端检查只接受两份近期的明确观察，不能以打开页面代替登录', () => {
  const now = Date.now()
  const checks = (raw: string) => clientChecks(raw, now).map((s) => s.ok)
  assert.deepEqual(checks(observations(now)), [true, true])
  for (const value of ['', 'null', observations(now - 120000), observations(now + 1),
    observations(now).replace('{', '{"dot":{},')])
    assert.deepEqual(checks(value), [false, false])
  for (const k of Object.keys(ready)) {
    const raw = JSON.stringify({ checkedAt: now, dot: ready, muse: { ...ready, [k]: false } })
    assert.deepEqual(checks(raw), [true, false])
  }
})

// The normal check sequence tests before building. Isolate the CLI and its
// assets so missing-build and dependency cases never change the real checkout.
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'collab-control-'))
  const home = join(root, 'long path '.repeat(10) + '中文')
  const bin = join(root, 'bin', 'agent-collab.mjs')
  const dist = join(root, 'dist')
  for (const path of ['server', 'shared', 'bin', 'package.json', '.nvmrc']) cpSync(path, join(root, path), { recursive: true })
  const linkDependencies = () => symlinkSync(resolve('node_modules'), join(root, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir')
  linkDependencies()
  mkdirSync(join(dist, 'assets'), { recursive: true })
  writeFileSync(join(dist, 'index.html'), '<link href="/assets/a.css"><script src="/assets/a.js"></script>')
  for (const name of ['a.css','a.js']) writeFileSync(join(dist, 'assets', name), '/* test */')
  const env = { ...process.env, COLLAB_HOME: home, COLLAB_PORT: '0', COLLAB_EXCHANGE: join(home, 'exchange'),
    COLLAB_OPEN: '0' }
  // Replace the OS launcher in the isolated copy, even when a test opts in.
  const opens = join(root, 'opens.txt')
  writeFileSync(join(root, 'server', 'browser.ts'), `
    import { appendFileSync } from 'node:fs'
    export async function openBoard(url: string) {
      const page = await fetch(url)
      appendFileSync(new URL('../opens.txt', import.meta.url), [process.env.COLLAB_CHILD ?? '-', url, page.status].join(' ') + '\\n')
      if (process.env.TEST_OPEN_FAIL) throw new Error('No browser')
    }
  `)
  async function cli(verb: string | string[], expected = 0, override = {}, input?: string) {
    const args = Array.isArray(verb) ? verb : input === undefined ? [verb] : [verb, '--clients']
    const { stdout, stderr, exitCode } = await execaNode(bin, args, {
      cwd: tmpdir(), env: { ...env, ...override }, timeout: 15000, input: input ?? '', reject: false
    })
    assert.equal(exitCode, expected, stdout + stderr)
    return JSON.parse(stdout)
  }
  t.after(async () => {
    try {
      if (!existsSync(join(root, 'node_modules'))) linkDependencies()
      await cli('stop')
    } finally {
      rmSync(root, { force: true, recursive: true, maxRetries: 5 })
    }
  })
  return { bin, env, home, cli, dist, root, opens }
}

test('新实例就绪后才打开实际地址，后台只开一次，复用、自检、失败和静默调用不打扰', async (t) => {
  const { cli, opens } = fixture(t)
  const auto = { COLLAB_OPEN: undefined }
  await cli('doctor', 0, auto)
  await cli('start', 1, auto, '')
  await cli('start')
  await cli('stop')
  await cli(['start', '--no-open'], 0, auto)
  await cli('stop')
  assert.equal(existsSync(opens), false)
  const started = await cli('start', 0, auto)
  assert.equal(started.browserWarning, undefined)
  assert.equal((await cli('start', 0, auto)).started, false)
  await cli('status', 0, auto)
  await cli('stop', 0, auto)
  assert.equal(readFileSync(opens, 'utf8'), `- ${started.url}/ 200\n`)
  const again = await cli('start', 0, { ...auto, TEST_OPEN_FAIL: '1' })
  assert.ok(again.ok && again.running && again.started)
  assert.match(again.browserWarning, /手动打开/)
  assert.equal((await cli('status')).url, again.url)
})

test('外部自检不落盘，双端条件不满足、依赖缺失或资源残缺均不能启动', async (t) => {
  const { cli, home, dist, root } = fixture(t)
  assert.equal((await cli(['--home','relative','start'], 1)).ok, false)
  assert.equal((await cli(['--port','65536','start'], 1)).ok, false)
  const local = await cli('doctor')
  assert.ok(local.ok && !local.running && !local.clientsReady)
  assert.equal((await cli('doctor', 0, {}, observations())).clientsReady, true)
  const stale = await cli('start', 1, {}, observations(1))
  assert.ok(!stale.ok && stale.localReady && !stale.running)
  const raw = JSON.stringify({ checkedAt: Date.now(), dot: ready, muse: { ...ready, loggedIn: false } })
  const blocked = await cli('start', 1, {}, raw)
  assert.match(blocked.clients[1].message, /登录/)
  assert.equal((await cli('start', 1, {}, '')).ok, false)
  rmSync(join(dist, 'assets/a.js'))
  const failed = await cli('start', 1)
  assert.match(failed.checks.find((x: any) => x.name === 'build').message, /build/)
  rmSync(join(root, 'node_modules'), { recursive: true })
  const missing = await cli('doctor', 1)
  assert.match(missing.checks.find((x: any) => x.name === 'dependencies').message, /npm ci/)
  assert.equal(existsSync(home), false)
})

test('后台启动确认就绪，重复启动复用服务，停止只作用于目标工作区且可重开', async (t) => {
  const { cli, home, env } = fixture(t)
  const started = await cli('start', 0, {}, observations())
  assert.ok(started.ok && started.running && started.started && started.clientsReady && started.listening)
  const board = async () => (await (await fetch(started.url + '/api/state')).json()) as { folder: string }
  assert.equal((await board()).folder, env.COLLAB_EXCHANGE)
  const reused = await cli('start')
  assert.equal(reused.url, started.url)
  assert.equal(reused.started, false)
  assert.equal((await cli('start', 1, {}, '')).running, true)
  assert.equal((await cli('status')).url, started.url)
  const override = { COLLAB_EXCHANGE: join(home, 'other') }
  for (const action of ['start', 'status', 'stop'])
    assert.equal((await cli(action, 1, override)).ok, false)
  assert.equal(existsSync(override.COLLAB_EXCHANGE), false)
  assert.equal((await cli('stop', 0, { COLLAB_HOME: join(home, 'other') })).running, false)
  assert.equal((await board()).folder, env.COLLAB_EXCHANGE)
  const inbox = env.COLLAB_EXCHANGE
  writeFileSync(join(inbox, 'a.task.json'), JSON.stringify({ from: 'muse', title: '一', body: '二' }))
  const result = await fetch(started.url + '/api/command', {
    method: 'POST',
    headers: { Origin: started.url, 'Content-Type': 'application/json', 'X-Collab': 'local' },
    body: JSON.stringify({ op: 'action', id: 'a', version: 1, action: 'hold', text: '暂存' })
  })
  assert.equal(result.status, 200)
  const original = readFileSync(join(inbox, 'a.input.json'))
  const sse = await fetch(started.url + '/api/events', { signal: AbortSignal.timeout(5000) })
  assert.equal((await cli('stop')).running, false)
  assert.match(await sse.text(), /data: refresh/)
  await assert.rejects(fetch(started.url + '/api/state'))
  assert.deepEqual(await cli('stop'), { ok: true, running: false })
  const again = await cli('start')
  const { tasks } = await (await fetch(again.url + '/api/state')).json() as { tasks: { status:string; reason:string }[] }
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].status, 'held')
  assert.equal(tasks[0].reason, '暂存')
  assert.deepEqual(readFileSync(join(inbox, 'a.input.json')), original)
})

test('无关端口被占用时启动失败，不收取文件，不停止其他进程', async (t) => {
  const { cli, home, env } = fixture(t)
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  mkdirSync(env.COLLAB_EXCHANGE, { recursive: true })
  writeFileSync(join(env.COLLAB_EXCHANGE, 'a.task.json'), JSON.stringify({ from: 'dot', title: 'a', body: 'x' }))
  const override = { COLLAB_PORT: String(address.port) }
  assert.equal((await cli('start', 1, override)).ok, false)
  await assert.rejects(serve(home, address.port), { code: 'EADDRINUSE' })
  assert.equal(existsSync(join(home, 'private')), false)
  assert.equal(existsSync(join(env.COLLAB_EXCHANGE, 'a.input.json')), false)
  assert.equal((await cli('stop', 0, override)).running, false)
  assert.ok(server.listening)
})

test('前台模式也经过自检，崩溃后可清理失效通道并重新启动', async (t) => {
  const { cli, bin, env, opens } = fixture(t)
  const child = spawn(process.execPath, [bin, 'run'], {
    env: { ...env, COLLAB_OPEN: undefined }, stdio: ['ignore', 'pipe', 'inherit']
  })
  const exited = once(child, 'exit')
  try {
    const lines = createInterface({ input: child.stdout })
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(6000) })
    assert.match(line, /127\.0\.0\.1/)
    const status = await cli('status')
    assert.equal(status.running, true)
    assert.equal(readFileSync(opens, 'utf8'), `- ${status.url}/ 200\n`)
  } finally {
    child.kill('SIGKILL')
    await exited
  }
  assert.equal((await cli('status')).running, false)
  assert.equal((await cli('start')).running, true)
})

test('工作区存在没有控制接口的旧服务时，不误判已停止或开第二个实例', async (t) => {
  const { cli, home, env } = fixture(t)
  const app = await serve(home, 0, env.COLLAB_EXCHANGE)
  try {
    for (const verb of ['status', 'doctor', 'start', 'stop'])
      assert.match((await cli(verb, 1)).error, /占用/)
    assert.equal((await fetch(app.url + '/api/state')).status, 200)
  } finally {
    await app.close()
  }
})

test('统一入口从其他目录传路径和端口，自动定位任务实例并通过标准输入核对', async (t) => {
  const { cli, home, env } = fixture(t)
  const flags = ['--home', home, '--exchange', env.COLLAB_EXCHANGE, '--port', '0']
  const other = { COLLAB_HOME: join(home, 'other'), COLLAB_PORT: '1234' }
  assert.equal((await cli([...flags,'start'], 0, other)).listening, true)
  assert.equal((await cli(['assist','list'], 1, other)).ok, false)
  assert.equal((await cli(['status','--clients'], 1)).ok, false)
  writeFileSync(join(env.COLLAB_EXCHANGE, 't.task.json'), JSON.stringify({ from: 'dot', title: 't', body: 'x' }))
  const { tasks } = await cli([...flags,'assist','list'], 0, other)
  assert.equal(tasks[0].id, 't')
  const draft = JSON.stringify({ target: 'muse', dedicated: true, background: true, unchanged: true,
    loggedIn: true, idle: true, input: 'draft' })
  const result = await cli([...flags,'assist','gate','t','1','-'], 0, other, draft)
  assert.equal(result.next, 'stop')
  assert.equal(result.status, 'held')
  assert.equal((await cli([...flags,'stop'], 0, other)).running, false)
})

test('从调用目录读取 UTF-8 请求文件，不泄漏正文，不重复创建，不覆盖其他版本', async (t) => {
  const { root, env, cli } = fixture(t)
  await cli('start')
  const file = join(root, '含 空格.json')
  const args = ['assist', 'create', 'note-01', relative(tmpdir(), file)]
  const draft = { from: 'muse', title: '文本', body: '仅核对字数' }
  writeFileSync(file, JSON.stringify(draft))
  const result = await cli(args)
  assert.equal(result.status, 'pending')
  assert.equal(result.to, 'dot')
  assert.equal(result.issues, 0)
  assert.equal(JSON.stringify(result).includes(draft.body), false)
  assert.deepEqual(await cli(args), result)
  const original = join(env.COLLAB_EXCHANGE, 'note-01.input.json')
  assert.equal(JSON.parse(readFileSync(original, 'utf8')).body, draft.body)
  for (const invalid of [JSON.stringify({ ...draft, body: '变更' }),
    JSON.stringify({ ...draft, op: 'pause' }), '{"from":"dot","from":"muse","title":"a","body":"b"}']) {
    writeFileSync(file, invalid)
    assert.equal((await cli(args, 1)).ok, false)
  }
  assert.equal(JSON.parse(readFileSync(original, 'utf8')).body, draft.body)
  assert.equal((await cli(['assist','list'])).tasks.length, 1)
})

test('QA 草稿 CLI 只读且可复核，重启和文件变化使旧草稿失效，首阶段无报告和投影', async t => {
  const { root, env, cli, opens } = fixture(t)
  const source = join(root, '私有材料')
  mkdirSync(source)
  const { report, projection, input } = observeCase(true)
  const reportPath = join(source, 'private-report.json')
  const projectionPath = join(source, 'private-projection.json')
  writeFileSync(reportPath, json(report))
  writeFileSync(projectionPath, json(projection))
  const args = ['private-report.json', 'private-projection.json', '--root', relative(tmpdir(), source),
    '--report-sha256', sha(json(report)),
    '--external-id', input.externalId, '--attempt-id', input.attemptId, '--from', 'dot', '--material-version', 'v1',
    '--scope', input.scope, '--plan-sha', input.planSha!, '--projection-sha256', input.projectionSha256]
  const preview = ['assist', 'qa-draft', ...args]
  const apply = (hash: string, code = 0) => cli(['assist', 'qa-apply', ...args, '--reviewed', hash], code)
  const call = (...argv: string[]) => cli(['assist', ...argv])
  const exchange = (name: string) => join(env.COLLAB_EXCHANGE, name)
  const checkClean = (output: unknown) => {
    const raw = JSON.stringify(output)
    assert.doesNotMatch(raw, /private-|API-009|PARTIAL|BLOCKED|REVIEW_REQUIRED|私有材料|\.json|\/Users\//)
    for (const secret of [projection.meta.sourceSha256, input.projectionSha256, input.planSha!, sha(json(report))])
      assert.ok(!raw.includes(secret))
  }
  await cli('start')
  const first = await cli(preview)
  assert.equal(first.action, 'create')
  assert.equal(first.reportCheck, 'matched')
  const removed = structuredClone(report)
  removed.results[0].checks.pop()
  writeFileSync(reportPath, json(removed))
  const refused = await cli(preview, 1)
  assert.match(refused.error, /完整报告原字节/)
  assert.equal(refused.reviewHash, undefined)
  checkClean(refused)
  writeFileSync(reportPath, json(report))
  assert.equal(first.next, 'stop')
  checkClean(first)
  assert.deepEqual(await cli(preview), first)
  const duplicate = await cli([...preview, '--attempt-id', 'wrong'], 1)
  assert.match(duplicate.error, /重复/)
  checkClean(duplicate)
  const mismatch = await cli(preview.map(a => a === 'try-1' ? 'try-2' : a), 1)
  assert.equal(mismatch.reviewHash, undefined)
  checkClean(mismatch)
  await cli('stop')
  await cli('start')
  await apply(first.reviewHash, 1)
  const { id, reviewHash } = await cli(preview)
  writeFileSync(reportPath, JSON.stringify(report))
  await apply(reviewHash, 1)
  writeFileSync(reportPath, json(report))
  writeFileSync(projectionPath, JSON.stringify(projection))
  await apply(reviewHash, 1)
  writeFileSync(projectionPath, json(projection))
  assert.equal((await call('inbox')).tasks.length, 0)
  assert.equal(existsSync(exchange(id + '.input.json')), false)
  assert.equal((await apply(reviewHash)).status, 'pending')
  const existing = await cli(preview)
  assert.equal(existing.action, 'existing')
  assert.equal(existing.reviewHash, undefined)
  assert.equal(existing.comparison.reason, 'unreleased')
  checkClean(existing)
  await apply(reviewHash, 1)
  const visible = await call('show', id, '--notes')
  assert.equal(visible.version, 1)
  assert.equal(visible.materials.files.length, 1)
  assert.equal(visible.materials.files[0].key, 'brief')
  checkClean(visible)
  const brief = readFileSync(exchange(id + '.asset-brief.bin'))
  checkClean(JSON.parse(brief.toString()))
  assert.deepEqual(JSON.parse(brief.toString()), first.brief)
  assert.equal(existsSync(exchange(id + '.asset-report.bin')), false)
  assert.equal(existsSync(exchange(id + '.asset-projection.bin')), false)
  const gate = await call('gate', id, '1', JSON.stringify({
    target: 'muse', dedicated: true, loggedIn: true, idle: true, input: 'empty', unchanged: true, background: true
  }))
  assert.equal(gate.next, 'fill-once')
  await call('sent', id, '2')
  await call('read', id, '3', 'muse', 'brief', sha(brief))
  const expect = join(source, 'expected.json')
  writeFileSync(expect, json({ expectation: '独立预期', basis: '合成依据' }))
  await call('expect', id, '4', 'muse', expect)
  assert.equal(existsSync(exchange(id + '.actual.json')), false)
  await call('release', id, '5', '仅本次隔离合成材料')
  for (const [i, key, expected] of [[6, 'report', report], [7, 'projection', projection]] as const) {
    const waiting = await cli(preview)
    assert.equal(waiting.comparison.reason, 'unread')
    checkClean(waiting)
    const bytes = readFileSync(exchange(id + '.asset-' + key + '.bin'))
    assert.deepEqual(bytes, json(expected))
    await call('read', id, String(i), 'muse', key, sha(bytes))
  }
  const ready = await call('show', id)
  const result = { inputHash: ready.inputHash, materialHash: ready.materials.materialHash, result: '验证交付' }
  writeFileSync(exchange(id + '.result.json'), json(result))
  await call('list')
  const receipt = await call('show', id)
  assert.equal(receipt.status, 'receipt')
  writeFileSync(exchange(id + '.receipt.json'), json({ resultHash: receipt.resultHash, decision: 'accept', reason: '合成签收' }))
  await call('list')
  const accepted = await cli(preview)
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.comparison.status, 'same')
  assert.equal(accepted.comparison.basis, 'registered')
  checkClean(accepted)
  const amended = structuredClone(report)
  amended.results[0].checks[0].reason = 'private-amended'
  writeFileSync(reportPath, json(amended))
  const changed = await cli(preview.map(s => s === sha(json(report)) ? sha(json(amended)) : s))
  assert.equal(changed.reportCheck, 'matched')
  assert.equal(changed.comparison.status, 'different')
  assert.equal(changed.comparison.report, 'different')
  assert.equal(changed.comparison.projection, 'same')
  assert.equal(changed.version, accepted.version)
  checkClean(changed)
  writeFileSync(reportPath, json(report))
  await cli([...preview, '--after', id], 1)
  assert.equal(existsSync(opens), false)
})

test('外部 CLI 按原单查证大文件交接，重启后锁定预期、同版补件与签收均只确认一次', async t => {
  const { root, env, cli, opens } = fixture(t)
  const call = (...args: string[]) => cli(['assist', ...args])
  const id = 'item-1'
  const source = join(root, '材料 source')
  const draft = join(root, 'request.json')
  const exchange = (name: string) => join(env.COLLAB_EXCHANGE, id + '.' + name)
  const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
  const context = { projectId: 'yakusokux-qa', externalId: 'sample-1', attemptId: 'trial1',
    round: 1, maxRounds: 2, materialVersion: 'v1' }
  const trace = () => call('find', '--trace', '--project-id', context.projectId,
    '--external-id', context.externalId, '--attempt-id', context.attemptId)
  const actual = { key: 'sealed', phase: 'actual', version: 'v1', source: 'dot' }
  mkdirSync(source)
  writeFileSync(join(source, 'input.bin'), Buffer.alloc(160 * 1024, 65))
  writeFileSync(join(source, '对照.txt'), 'private-answer')
  writeFileSync(draft, JSON.stringify({ from: 'dot', title: 'private-title', body: 'private-text', context,
    materials: { independent: true, files: [
      { key: 'A', phase: 'input', version: 'v1', source: 'dot', path: 'input.bin', sha256: sha(join(source, 'input.bin')) },
      { ...actual, state: 'missing' }
    ] } }))
  await cli('start')
  const create = ['create', id, draft, '--root', relative(tmpdir(), source)]
  assert.equal((await call(...create)).issues, 0)
  assert.equal((await call(...create)).version, 1)
  const facts = { target: 'muse', dedicated: true, loggedIn: true, idle: true, input: 'empty', unchanged: true, background: true }
  assert.equal((await call('gate', id, '1', JSON.stringify(facts))).next, 'fill-once')
  await call('sent', id, '2')
  await call('read', id, '3', 'muse', 'A', sha(exchange('asset-A.bin')))
  writeFileSync(draft, JSON.stringify({ expectation: 'private-expectation', basis: 'private-basis' }))
  await call('expect', id, '4', 'muse', draft)
  await cli('stop')
  await cli('start')
  const held = await trace()
  assert.equal(held.current.blocker, 'release-approval')
  assert.doesNotMatch(JSON.stringify(held), /private-|sealed|材料 source|\.txt/)
  assert.equal(held.matches[0].diagnostics[0].code, 'same-request')
  assert.equal(existsSync(exchange('actual.json')), false)
  await call('release', id, '5', 'private-consent')
  const supply = ['supply', id, '6', draft, '--root', source]
  const prepare = (version: string) => writeFileSync(draft, JSON.stringify({
    files: [{ ...actual, version, path: '对照.txt', sha256: sha(join(source, '对照.txt')) }]
  }))
  prepare('v2')
  await cli(['assist', ...supply], 1)
  const blocked = await trace()
  assert.equal(blocked.matches[0].diagnostics.at(-1).code, 'version-mismatch')
  assert.deepEqual(blocked.current.missing, ['sealed'])
  assert.equal(blocked.matches[0].version, 6)
  prepare('v1')
  await call(...supply)
  await call('read', id, '7', 'muse', 'sealed', sha(exchange('asset-sealed.bin')))
  const { inputHash, materials } = await call('show', id)
  assert.equal((await call('instructions', id)).next, 'stop')
  writeFileSync(exchange('result.json'), JSON.stringify({ inputHash, materialHash: materials.materialHash, result: 'private-result' }))
  await call('list')
  const { resultHash } = await call('show', id)
  assert.ok(resultHash)
  writeFileSync(exchange('receipt.json'), JSON.stringify({ resultHash, decision: 'accept', reason: 'private-reason' }))
  await call('list')
  const final = await trace()
  assert.equal(final.current.status, 'accepted')
  assert.equal(final.matches[0].history.filter((e: {action: string}) => e.action === 'sent').length, 1)
  assert.doesNotMatch(JSON.stringify(final), /private-|\.txt|\.bin|材料 source/)
  assert.equal((await call('inbox')).tasks.length, 0)
  assert.equal((await trace()).revision, final.revision)
  assert.equal(existsSync(opens), false)
})

test('按外部编号只读查轮次，收件和补件保留原进度，导出默认不带私人文本', async (t) => {
  const { cli, root, env, bin } = fixture(t)
  const { url } = await cli('start')
  const file = join(root, 'request.json')
  const context = { projectId: 'P.1', externalId: 'Item-27', attemptId: 'r1', materialVersion: 'a', round: 1, maxRounds: 2 }
  const first = { from: 'dot', title: 'private-title', body: 'private-body', context }
  const create = (id: string, data: object, expected = 0) => {
    writeFileSync(file, JSON.stringify(data))
    return cli(['assist', 'create', id, file], expected)
  }
  const call = (...args: string[]) => cli(['assist', ...args])
  assert.equal((await create('first', first)).status, 'pending')
  assert.equal((await create('duplicate', first, 1)).ok, false)
  const observation = { target: 'muse', dedicated: true, loggedIn: true, idle: true,
    input: 'empty', unchanged: true, background: true }
  assert.equal((await call('gate', 'first', '1', JSON.stringify(observation))).next, 'fill-once')
  assert.equal((await call('sent', 'first', '2')).status, 'sent')
  for (const [index, step] of ['receive', 'claim', 'begin'].entries()) {
    const result = await call(step, 'first', String(index + 3), 'muse', 'private-' + step)
    assert.equal(result.next, 'stop')
    assert.equal(result.version, index + 4)
  }
  assert.equal((await cli(['assist', 'begin', 'first', '5', 'muse', '重复'], 1)).ok, false)
  const complete = await fetch(url + '/api/command', {
    method: 'POST',
    headers: { Origin: url, 'Content-Type': 'application/json', 'X-Collab': 'local' },
    body: JSON.stringify({ op: 'action', id: 'first', version: 6, action: 'complete', text: 'private-result' })
  })
  assert.equal(complete.status, 200)
  const supplement = 'private-note · 第二段\n\n![link](https://example.invalid/)'
  const result = await call('request-supplement', 'first', '7', supplement)
  assert.equal(result.status, 'returned')
  assert.equal(result.next, 'stop')
  assert.match(result.guidance, /必要前提、排除条件/)
  assert.doesNotMatch(JSON.stringify(result), /private-|example.invalid/)
  const previous = await call('show', 'first')
  assert.equal(previous.decision, null)
  assert.equal(previous.nextId, null)
  assert.equal(previous.activity.receive.actor, 'muse')
  assert.equal(previous.activity.receive.evidence, undefined)
  await create('second', { ...first, context: {
    ...context, round: 2, materialVersion: 'b', kind: 'supplement', parentId: 'first',
    parentResultHash: previous.resultHash
  } })
  await create('other', { ...first, context: { ...context, attemptId: 'r2' } })
  await cli('stop')
  await cli('start')
  const matches = await call('find', '--external-id', 'Item-27')
  assert.deepEqual(matches.matches.map((m: { id: string }) => m.id), ['first', 'second', 'other'])
  const found = await call('find', '--external-id', 'Item-27', '--project-id', 'P.1', '--attempt-id', 'r1')
  assert.equal(found.matches.length, 2)
  assert.equal(found.matches[0].nextId, 'second')
  assert.equal(found.matches[1].context.parentResultHash, previous.resultHash)
  const tracing = ['find', '--external-id', 'Item-27', '--project-id', 'P.1', '--attempt-id', 'r1', '--trace']
  const trace = await call(...tracing)
  assert.equal(trace.matches.length, 2)
  assert.equal(trace.current.id, 'second')
  assert.equal(trace.current.round, 2)
  assert.equal(trace.matches[0].history.at(-1).action, 'request-supplement')
  assert.equal(trace.matches[0].supplement.outcome, 'round-created')
  assert.equal(trace.matches[0].supplement.until, trace.matches[1].createdAt)
  assert.equal(trace.matches[0].supplement.durationMs, trace.matches[1].createdAt - trace.matches[0].history.at(-1).at)
  assert.ok(trace.matches[0].diagnostics.some((d: { code: string }) => d.code === 'stale-version'))
  assert.doesNotMatch(JSON.stringify(trace), /private-|inputFile|prompt|resultFile|example\.invalid/)
  assert.equal((await call(...tracing, '--notes')).matches[0].reason, supplement)
  await cli(['assist', 'find', '--external-id', 'Item-27', '--trace'], 1)
  assert.equal((await call(...tracing)).revision, matches.revision)
  assert.deepEqual((await call('find', '--external-id', 'item-27')).matches, [])
  const history = await call('history', 'first')
  assert.equal(history.revision, matches.revision)
  assert.deepEqual(history.history.map((event: { action: string }) => event.action),
    ['create', 'prepare', 'sent', 'receive', 'claim', 'begin', 'complete', 'request-supplement'])
  assert.deepEqual(await call('export', 'first', '--format', 'json'), history)
  assert.doesNotMatch(JSON.stringify([matches, found, previous, history]), /private-|inputFile|prompt|resultFile/)
  const withNotes = await call('export', 'first', '--notes')
  assert.equal(withNotes.reason, supplement)
  assert.equal(withNotes.history.at(-1).note, supplement)
  assert.equal(withNotes.activity.begin.evidence, 'private-begin')
  assert.doesNotMatch(JSON.stringify(withNotes), /private-(body|title|result)/)
  const { stdout } = await execaNode(bin, ['assist', 'export', 'first', '--format', 'markdown', '--notes'], { env })
  assert.match(stdout, /^# 交接记录草稿/)
  assert.match(stdout, /private-note/)
  assert.doesNotMatch(stdout, /private-(body|title|result)|^!\[link\]/m)
  assert.equal((await call('show', 'first')).revision, matches.revision)
})

test('系统快捷方式能从其他目录启停同一工作区', async (t) => {
  if (!['darwin', 'win32'].includes(process.platform)) return t.skip('仅在对应桌面系统执行快捷方式')
  const { cli, env, root } = fixture(t)
  const [start, stop] = process.platform === 'win32'
    ? ['start.cmd', 'stop.cmd'] : ['启动工作台.command', '停止工作台.command']
  for (const name of [start, stop]) cpSync(name, join(root, name))
  const launch = execa({ cwd: tmpdir(), env, timeout: 15000, stdin: 'ignore', reject: false })
  const app = launch(join(root, start))
  try {
    const lines = createInterface({ input: app.stdout })
    const [first] = await once(lines, 'line', { signal: AbortSignal.timeout(8000) })
    assert.match(first, /127\.0\.0\.1:/)
    assert.equal((await cli('status')).listening, true)
    const closed = await launch(join(root, stop))
    assert.equal(closed.exitCode, 0, closed.stderr)
    assert.deepEqual(JSON.parse(closed.stdout), { ok: true, running: false })
    assert.equal((await app).exitCode, 0)
    assert.equal((await cli('status')).running, false)
  } finally {
    if (app.nodeChildProcess.exitCode === null) await cli('stop')
  }
})

test('本地演练覆盖继承的通知仓库，重启保留演练记录，不访问 gh 或消耗外发去重记录', async (t) => {
  const { cli, home, root, env } = fixture(t)
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
  const log = join(root, 'unexpected-gh.txt')
  const override = { [key]: root, COLLAB_BARK_REPO: 'example/unused', FAKE_LOG: log }
  const windows = process.platform === 'win32'
  writeFileSync(join(root, windows ? 'gh.cmd' : 'gh'), windows
    ? '@echo off\r\necho called>>"%FAKE_LOG%"\r\nexit /b 1\r\n'
    : '#!/bin/sh\necho called >> "$FAKE_LOG"\nexit 1\n', { mode: 0o700 })
  const options = ['--bark-dry-run', '--blocked-after', '30']
  assert.equal((await cli(['doctor', ...options], 0, override)).ok, true)
  assert.equal(existsSync(home), false)
  assert.equal((await cli(['start', ...options, '--bark', 'example/live'], 1, override)).ok, false)
  const start = await cli(['start', ...options], 0, override)
  assert.equal(start.bark.dryRun, true)
  assert.equal(start.bark.repo, undefined)
  assert.equal(start.bark.seconds, 30)
  assert.equal((await cli(['start', '--bark', 'example/live'], 1, override)).ok, false)
  const request = join(root, 'source.json')
  writeFileSync(request, JSON.stringify({ from: 'dot', title: '资料', body: 'private-body' }))
  await cli(['assist','create','local-test',request])
  await cli(['assist','approval','local-test','1','muse'])
  const { bark } = await cli('status')
  assert.equal(bark.latest.state, 'simulated')
  assert.equal(bark.latest.source, 'muse')
  assert.equal(bark.latest.kind, 'review')
  assert.equal(bark.latest.runId, undefined)
  await cli('stop')
  const again = await cli(['start', ...options], 0, override)
  assert.deepEqual(again.bark, bark)
  await cli('stop')
  assert.equal(existsSync(log), false)
  assert.equal(existsSync(join(home, 'private', 'reminders.json')), false)
  assert.doesNotMatch(readFileSync(join(home, 'private', 'reminders.dry-run.json'), 'utf8'), /private-body/)
})

test('命令行启用通知后从独立进程转交审批和 Codex 事件，测试中只用隔离的 gh 替身', async (t) => {
  const { env, root, cli, bin } = fixture(t)
  const log = join(root, 'dispatch.txt')
  const windows = process.platform === 'win32'
  // A private PATH prevents any call to the real GitHub CLI.
  const fake = windows
    ? '@echo off\r\nif "%1"=="api" (echo active) else (echo %*>>"%FAKE_LOG%")\r\n'
    : '#!/bin/sh\nif [ "$1" = api ]; then echo active; else echo "$*" >> "$FAKE_LOG"; fi\n'
  writeFileSync(join(root, windows ? 'gh.cmd' : 'gh'), fake, { mode: 0o700 })
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
  const sandbox = { [pathKey]: root, FAKE_LOG: log }
  const args = ['start','--bark','example/unused','--blocked-after','30']
  const started = await cli(args, 0, sandbox)
  assert.equal(started.bark.seconds, 30)
  assert.equal((await cli('start', 1, sandbox)).ok, false)
  assert.equal((await cli('doctor', 0, sandbox)).bark.repo, 'example/unused')
  assert.equal((await cli(['start', '--bark-dry-run', '--blocked-after', '30'], 1, sandbox)).ok, false)
  assert.equal(existsSync(log), false)
  assert.equal((await cli(['start','--bark','example/other'], 1, sandbox)).ok, false)
  const request = join(root, 'source.json')
  writeFileSync(request, JSON.stringify({ from: 'dot', title: '资料', body: 'private-body' }))
  await cli(['assist','create','secret-id', request])
  const hold = await cli(['assist','approval','secret-id','1','muse'])
  assert.equal(hold.status, 'held')
  assert.equal(hold.next, 'stop')
  async function hook(event: string) {
    const { stdout, stderr } = await execaNode(bin, ['codex-hook'], {
      env, input: JSON.stringify({ hook_event_name: event, tool_input: { command: 'private-tool' } })
    })
    assert.equal(stdout + stderr, '')
  }
  async function waitForDispatch(source: string) {
    const until = Date.now() + 6000
    do {
      const { bark } = await cli('status')
      if (bark.latest?.state === 'dispatched' && bark.latest.source === source) return
    } while (Date.now() < until)
    assert.fail('未收到预期的模拟通知')
  }
  await waitForDispatch('muse')
  await hook('PostToolUse')
  await hook('PermissionRequest')
  await hook('PermissionRequest')
  await waitForDispatch('codex')
  await cli('stop')
  await cli(args, 0, sandbox)
  const items = (await cli(['assist', 'list'])).tasks
  assert.equal(items[0].approval, 'muse')
  assert.equal(items[0].status, 'held')
  assert.deepEqual(readFileSync(log, 'utf8').trim().split(/\r?\n/).map((v) => v.trim()), ['muse','codex'].map(
    (name) => 'workflow run bark.yml -R github.com/example/unused -f kind=review -f source=' + name
  ))
})
