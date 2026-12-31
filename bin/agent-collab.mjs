#!/usr/bin/env node
// Keep this entry point loadable even before dependencies or TS support exist.
try {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major !== 24 || minor < 19) throw new Error('请先安装 Node.js 24.19.0 或更新的 24.x')
  await import('../server/main.ts')
} catch (err) {
  const message = err.code === 'ERR_MODULE_NOT_FOUND'
    ? '命令行依赖缺失，请在 agent-collab 目录执行 npm ci --ignore-scripts'
    : err.message
  console.log(JSON.stringify({ ok: false, error: message, checks: [
    { name: err.code === 'ERR_MODULE_NOT_FOUND' ? 'dependencies' : 'runtime', ok: false, message }
  ] }))
  process.exitCode = 1
}
