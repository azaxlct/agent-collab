import { randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import type { Reminders } from './reminders.ts'
import type { serve } from './http.ts'

type App = Awaited<ReturnType<typeof serve>>
export type Config = { home: string; exchange: string; port: number }
type Instance = {
  running: true
  url: string
  exchange: string
  listening: boolean
  paused: boolean
  issues: number
  bark?: ReturnType<Reminders['state']>
}
const socket = 'agent-collab.sock'
const windows = process.platform === 'win32'
const host = '127.0.0.1'
const protocol = 'agent-collab/1'
const missing = () => ({ running: false as const })
const nonce = () => randomBytes(32).toString('hex')
const marker = (dir: string) => join(dir, 'agent-collab.control')

// On Windows keep both random values in the user's private directory. A stale
// port can be reused by another listener, so verify its greeting before sending
// the independent client token. A copied workspace must not address the original.
function endpoint(dir: string) {
  const file = marker(dir)
  const st = lstatSync(file, { throwIfNoEntry: false })
  if (!st) return
  if (!st.isFile() || st.nlink !== 1 || st.size > 16384)
    throw new Error('控制通道记录必须是独立普通文件')
  let info: { dir: string; port: number; hello: string; token: string }
  try {
    info = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new Error('无法读取工作区控制通道记录')
  }
  const valid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
  if (!Number.isInteger(info?.port) || info.port < 1 || info.port > 65535 ||
      typeof info.dir !== 'string' || !valid(info.hello) || !valid(info.token))
    throw new Error('工作区控制通道记录无效')
  if (info.dir === dir) return info
}

// CLI processes only. Keep the socket name relative even for long macOS home
// paths. Resolve all configuration paths before changing the working directory.
function enter(home: string) {
  const dir = join(home, 'private')
  const st = lstatSync(dir, { throwIfNoEntry: false })
  if (!st) return
  if (!st.isDirectory()) throw new Error('私有目录不能是链接或文件')
  if (windows) return realpathSync.native(dir)
  process.chdir(dir)
  const file = lstatSync(socket, { throwIfNoEntry: false })
  if (file && !file.isSocket()) throw new Error('控制通道位置已被其他文件占用')
  return dir
}

export function snapshot(app: App, reminders?: Reminders): Instance {
  const { listening, paused, problems, folder } = app.service.state()
  return { running: true, url: app.url, exchange: folder, listening, paused, issues: problems.length,
    ...(reminders && { bark: reminders.state() }) }
}

// Only the SQLite writer may replace stale control files. Windows uses an
// authenticated loopback socket rather than a network-addressable named pipe.
export async function manage(app: App, home: string, reminders?: Reminders,
  qa?: { key: string; freeze: () => void }) {
  const dir = enter(home)
  if (!dir) throw new Error('无法找到工作区私有目录')
  const auth = windows ? { hello: nonce(), token: nonce() } : undefined
  if (auth) endpoint(dir)
  else if (lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socket)
  const server = createServer((client) => {
    client.on('error', () => client.destroy())
    client.setTimeout(5000, () => client.destroy())
    const report = () => client.write(JSON.stringify({ protocol, ...snapshot(app, reminders), qaKey: qa?.key }) + '\n')
    let pending = auth
    if (pending) client.write(pending.hello + '\n')
    else report()
    let request = ''
    client.on('data', (chunk) => {
      request += chunk.toString()
      if (request.length > 65 || !server.listening) return client.destroy()
      if (!request.includes('\n')) return
      if (pending) {
        if (request !== pending.token + '\n') return client.destroy()
        pending = undefined
        request = ''
        report()
        return
      }
      if (request === 'codex\n' && reminders) {
        reminders.permission()
        client.end('noted\n')
        return
      }
      if (request !== 'stop\n') return client.destroy()
      client.pause()
      app.close().then(() => client.end('stopped\n'), () => client.end('failed\n'))
    })
  })
  if (auth) server.listen(0, host)
  else server.listen(socket)
  await once(server, 'listening')
  if (auth) {
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('无法确认控制通道')
      const temp = marker(dir) + '.' + nonce() + '.tmp'
      writeFileSync(temp, JSON.stringify({ dir, port: address.port, ...auth }), { flag: 'wx', mode: 0o600 })
      try {
        renameSync(temp, marker(dir))
      } catch (error) {
        unlinkSync(temp)
        throw error
      }
    } catch (error) {
      server.close()
      throw error
    }
  }
  // CLI, signals and the management page all close the same instance.
  app.onStopping(() => {
    reminders?.close()
    server.close()
    // Freeze before the watcher and queue close. A diagnostic failure must
    // never keep a test running after the operator has requested a stop.
    try { qa?.freeze() } catch { /* qa end reports a missing snapshot */ }
    // Remove only our own marker before releasing the writer lock.
    if (auth) {
      try {
        if (endpoint(dir)?.hello === auth.hello) unlinkSync(marker(dir))
      } catch { /* A stale marker is handled on the next start. */ }
    }
  })
  reminders?.start(app.service)
  return app.close
}

export function matches(config: Config, instance: Instance) {
  if (config.port !== 0 && instance.url !== 'http://127.0.0.1:' + config.port) return false
  if (resolve(config.exchange) === instance.exchange) return true
  try {
    return realpathSync.native(config.exchange) === realpathSync.native(instance.exchange)
  } catch {
    return false
  }
}

export function matchesExplicit(config: Config, instance: Instance) {
  return matches({
    ...config,
    port: process.env.COLLAB_PORT === undefined ? 0 : config.port,
    exchange: process.env.COLLAB_EXCHANGE === undefined ? instance.exchange : config.exchange
  }, instance)
}

export async function inspect(config: Config, request: boolean | 'codex' = false,
  qaKey?: string): Promise<Instance | { running: false }> {
  const dir = enter(config.home)
  if (!dir) return missing()
  const auth = windows ? endpoint(dir) : undefined
  if (windows && !auth) return missing()
  const client = auth ? connect(auth.port, host) : connect(socket)
  client.setEncoding('utf8')
  const controller = new AbortController()
  client.once('close', () => controller.abort())
  const timer = setTimeout(() => controller.abort(), 6000)
  const options = { signal: controller.signal }
  try {
    try {
      await once(client, 'connect', options)
    } catch (error) {
      if (['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? ''))
        return missing()
      throw new Error('无法连接工作区控制通道，请核对服务状态')
    }
    const read = async () => {
      let data = ''
      while (!data.includes('\n')) {
        const [chunk] = await once(client, 'data', options)
        data += chunk.toString()
        if (data.length > 16384) throw new Error('控制通道响应过长')
      }
      return data.trim()
    }
    if (auth) {
      // A stale port can be occupied or silent. In both cases the caller still
      // checks the SQLite writer lock before treating this workspace as stopped.
      if (await read().catch(() => '') !== auth.hello) return missing()
      client.write(auth.token + '\n')
    }
    const info = JSON.parse(await read())
    if (info.protocol !== protocol || info.running !== true || typeof info.exchange !== 'string' ||
        !/^http:\/\/127\.0\.0\.1:\d+$/.test(info.url))
      throw new Error('无法识别工作区服务')
    const { protocol: _, qaKey: actualKey, ...instance } = info
    if (qaKey && (actualKey !== qaKey || !matches(config, instance)))
      throw new Error('无法核实本次 QA 专用实例，未操作其他服务')
    if (!request) return instance
    if (request === 'codex') {
      if (!instance.bark || !matchesExplicit(config, instance)) return instance
      client.write('codex\n')
      await read()
      return instance
    }
    // Home selects the instance. Explicitly supplied port / exchange must agree.
    if (!matchesExplicit(config, instance)) throw new Error('运行中的端口或共享目录不同，未停止服务')
    client.write('stop\n')
    if (await read() !== 'stopped') throw new Error('停止未确认，请检查原工作区')
    return missing()
  } finally {
    clearTimeout(timer)
    client.destroy()
  }
}
