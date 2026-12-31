import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { serve } from './http.ts'

process.umask(0o077)
const [major, minor] = process.versions.node.split('.').map(Number)
if (major !== 24 || minor < 19) throw new Error('请使用 Node.js 24.19.0 或更新的 24.x 版本')
if (!existsSync(new URL('../dist/index.html', import.meta.url)))
  throw new Error('请先执行 npm run build')
const home = resolve(process.env.COLLAB_HOME || join(homedir(), 'AgentCollab'))
const port = Number(process.env.COLLAB_PORT ?? 47831)
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('请指定有效端口')
const app = await serve(home, port, process.env.COLLAB_EXCHANGE)
console.log('Agent Collab 本机工作台  ' + app.url)
console.log('共享目录  ' + app.service.state().folder)
console.log('程序不操作浏览器。按 Ctrl+C 停止，任务会保留。')
let closing = false
async function stop() {
  if (closing) return
  closing = true
  await app.close()
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
