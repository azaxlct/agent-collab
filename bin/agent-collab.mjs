#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// QA shells may select an earlier Node 24 than this repository. Use the
// already installed pinned runtime for this invocation only, without a shell.
function qaRuntime() {
  const args = process.argv.slice(2)
  if (process.env.COLLAB_NODE_RETRY || !args.some(arg => arg === 'qa' || arg === '--qa-run')) return
  const version = readFileSync(new URL('../.nvmrc', import.meta.url), 'utf8').trim()
  if (!/^24\.\d+\.\d+$/.test(version)) return
  const file = process.platform === 'win32'
    ? process.env.NVM_HOME && join(process.env.NVM_HOME, 'v' + version, 'node.exe')
    : join(process.env.NVM_DIR || join(homedir(), '.nvm'), 'versions', 'node', 'v' + version, 'bin', 'node')
  if (file && existsSync(file)) return file
}

// Keep this entry point loadable even before dependencies or TS support exist.
try {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major === 24 && minor >= 19) await import('../server/main.ts')
  else {
    const file = major === 24 && qaRuntime()
    if (!file) throw new Error('请先安装 Node.js 24.19.0 或更新的 24.x')
    const child = spawnSync(file, process.argv.slice(1), {
      stdio: 'inherit', windowsHide: true, env: { ...process.env, COLLAB_NODE_RETRY: '1' }
    })
    if (child.status === null) throw new Error('未确认 QA 命令结果，请先核对原单状态')
    process.exitCode = child.status
  }
} catch (err) {
  const message = err.code === 'ERR_MODULE_NOT_FOUND'
    ? '命令行依赖缺失，请在 agent-collab 目录执行 npm ci --ignore-scripts'
    : err.message
  console.log(JSON.stringify({ ok: false, error: message, checks: [
    { name: err.code === 'ERR_MODULE_NOT_FOUND' ? 'dependencies' : 'runtime', ok: false, message }
  ] }))
  process.exitCode = 1
}
