import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { serve } from '../server/http.ts'
import { inspect, manage } from '../server/instance.ts'

test('页面只停止确认时的实例，通知其他页面并保留暂停和原单', async (t) => {
  const cwd = process.cwd()
  const home = mkdtempSync(join(tmpdir(), 'collab-page-'))
  const cfg = { home, port: 0, exchange: join(home, 'exchange') }
  let app = await serve(home, 0)
  t.after(async () => {
    process.chdir(cwd)
    await app.close()
    rmSync(home, { recursive: true, force: true })
  })
  const stop = await manage(app, home)
  const { url } = app
  const headers = { Origin: url, 'X-Collab': 'local', 'Content-Type': 'application/json' }
  const request = (instance: string, overrides = {}) => fetch(url + '/api/stop', {
    method: 'POST', headers: { ...headers, ...overrides }, body: JSON.stringify({ instance })
  })
  const state = await fetch(url + '/api/state')
  const id = state.headers.get('x-collab-instance')
  assert.ok(id)
  await state.json()
  assert.equal((await fetch(url + '/api/stop')).status, 404)
  assert.equal((await request(id, { Origin: 'https://example.org' })).status, 403)
  assert.equal((await request(id, { 'X-Collab': '' })).status, 403)
  assert.equal((await request('')).status, 409)
  assert.equal((await inspect(cfg)).running, true)
  const board = app.service.command({ op: 'create', id: 'local', from: 'dot', title: '保留', body: '待办' })
  app.service.command({ op: 'pause', revision: board.revision, paused: true })
  const events = await fetch(url + '/api/events', { signal: AbortSignal.timeout(5000) })
  const response = await request(id)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { stopped: true })
  assert.match(await events.text(), /event: stopped\ndata: stopped\n\n/)
  assert.equal((await inspect(cfg)).running, false)
  await stop()
  await assert.rejects(fetch(url + '/api/state'))

  app = await serve(home, Number(new URL(url).port))
  await manage(app, home)
  assert.equal((await request(id)).status, 409)
  assert.equal((await inspect(cfg)).running, true)
  const restored = app.service.state()
  assert.equal(restored.paused, true)
  assert.deepEqual(restored.tasks.map(t => [t.id, t.status]), [['local', 'pending']])
  assert.equal((await inspect(cfg, true)).running, false)
})

test('Windows 工作区副本和被重用的控制端口不能停止其他实例', {
  skip: process.platform !== 'win32'
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'collab-instance-'))
  const stops: (() => Promise<void>)[] = []
  t.after(async () => {
    for (const stop of stops) await stop()
    rmSync(root, { recursive: true, force: true })
  })
  const config = (name: string) => {
    const home = join(root, name)
    return { home, port: 0, exchange: join(home, 'exchange'), file: join(home, 'private', 'agent-collab.control') }
  }
  const a = config('A'), b = config('B'), copy = config('副本')
  for (const cfg of [a, b]) {
    const app = await serve(cfg.home, 0)
    try {
      stops.push(await manage(app, cfg.home))
    } catch (error) {
      await app.close()
      throw error
    }
  }
  mkdirSync(join(copy.home, 'private'), { recursive: true })
  copyFileSync(a.file, copy.file)
  assert.equal((await inspect(copy, true)).running, false)
  assert.equal((await inspect(a)).running, true)

  const original = readFileSync(a.file, 'utf8')
  const { port } = JSON.parse(readFileSync(b.file, 'utf8'))
  writeFileSync(a.file, JSON.stringify({ ...JSON.parse(original), port }))
  assert.equal((await inspect(a, true)).running, false)
  assert.equal((await inspect(b)).running, true)
  writeFileSync(a.file, original)
  assert.equal((await inspect(a, true)).running, false)
  assert.equal(existsSync(a.file), false)
  assert.equal((await inspect(b)).running, true)
})
