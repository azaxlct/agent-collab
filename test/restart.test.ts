import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import type { Board } from '../shared/model.ts'
import { serve } from '../server/http.ts'

test('独立服务登记后被强制中断，恢复原编号并补收到停机期间的真实文件', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'collab-restart-'))
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {serve} from './server/http.ts'
    const app=await serve(process.argv[1],0)
    console.log(app.url)
  `,
      root
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  )
  const exited = once(child, 'exit')
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    await exited
    rmSync(root, { force: true, recursive: true })
  })
  const lines = createInterface({ input: child.stdout })
  const [url] = await once(lines, 'line', { signal: AbortSignal.timeout(6000) })
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/)
  const post = async (data: object) => {
    const r = await fetch(url + '/api/command', {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json', 'X-Collab': 'local' },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(3000)
    })
    assert.equal(r.status, 200)
    return (await r.json()) as Board
  }
  const draft = { op: 'create', from: 'muse', title: '中断测试', body: '仅限隔离样本' }
  for (const id of ['unknown', 'arrived', 'busy']) {
    await post({ ...draft, id })
    await post({
      op: 'action',
      id,
      version: 1,
      action: id === 'busy' ? 'hold' : 'prepare',
      text: '保留原草稿'
    })
  }
  const latest = await post({ op: 'scan' })
  const inFlight = latest.tasks.find((t) => t.id === 'arrived')!
  assert.equal(inFlight.status, 'review')
  assert.ok(child.kill('SIGKILL'))
  const [code, signal] = await exited
  // Windows 强制终止进程可能只返回非零退出码，没有 POSIX 信号。
  if (process.platform === 'win32' && !signal) assert.ok(typeof code === 'number' && code !== 0)
  else assert.equal(signal, 'SIGKILL')
  writeFileSync(
    inFlight.resultFile,
    JSON.stringify({ inputHash: inFlight.inputHash, result: '原编号返回' })
  )
  const restored = await serve(root, 0)
  try {
    const { tasks, problems } = restored.service.state()
    assert.deepEqual(problems, [])
    assert.equal(tasks.length, 3)
    assert.equal(tasks.find((t) => t.id === 'busy')?.reason, '保留原草稿')
    assert.equal(tasks.find((t) => t.id === 'busy')?.status, 'held')
    assert.equal(tasks.find((t) => t.id === 'unknown')?.status, 'review')
    assert.equal(tasks.find((t) => t.id === 'arrived')?.status, 'receipt')
    assert.throws(() =>
      restored.service.command({ op: 'action', id: 'unknown', version: 2, action: 'prepare' })
    )
    assert.deepEqual(restored.service.command({ op: 'scan' }).tasks, tasks)
  } finally {
    await restored.close()
  }
})
