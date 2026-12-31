import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { serve } from '../server/http.ts'
import { inspect, manage } from '../server/instance.ts'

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
