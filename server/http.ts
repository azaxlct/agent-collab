import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { isUtf8 } from 'node:buffer'
import { Service } from './service.ts'
import type { Attempt } from './context.ts'
import { Conflict, Invalid, object, parseUniqueJson } from './protocol.ts'

const web = fileURLToPath(new URL('../dist/', import.meta.url))
const guardHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy':
    "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'self'",
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin'
}
const mime: Record<string, string> = {
  html: 'text/html',
  js: 'text/javascript',
  css: 'text/css',
  svg: 'image/svg+xml',
  png: 'image/png',
  woff2: 'font/woff2'
}
function json(res: ServerResponse, code: number, data: unknown) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}
async function readCommand(req: IncomingMessage, packageUpload: boolean) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > (packageUpload ? 23 * 1024 * 1024 : 128 * 1024))
      throw new Invalid(packageUpload ? '材料请求超出 23 MiB' : '请求超出 128 KiB')
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  if (!isUtf8(bytes)) throw new Invalid('需要 UTF-8 JSON')
  return parseUniqueJson(bytes.toString())
}

export async function serve(root: string, port = 47831, exchange?: string, attempt?: Attempt) {
  let service: Service | undefined
  const instance = randomUUID()
  let beforeClose: (() => void) | undefined
  let stopping: Promise<void> | undefined
  const clients = new Set<ServerResponse>()
  const ping = (res: ServerResponse) => res.write('data: refresh\n\n')
  let host = ''
  async function route(req: IncomingMessage, res: ServerResponse) {
    if (!service || !host) return json(res, 503, { error: '服务尚未就绪' })
    const path = req.url
    const origin = req.headers.origin
    if (
      req.headers.host !== host ||
      (origin && origin !== 'http://' + host) ||
      (req.headers['sec-fetch-site'] && !['none', 'same-origin'].includes(req.headers['sec-fetch-site']))
    )
      return json(res, 403, { error: '仅支持本机同源访问' })
    const packageUpload = path === '/api/materials'
    if (req.method === 'POST' && (path === '/api/command' || path === '/api/stop' ||
        path === '/api/qa-check' || packageUpload)) {
      if (
        origin !== 'http://' + host ||
        req.headers['x-collab'] !== 'local' ||
        req.headers['content-type']?.split(';')[0] !== 'application/json'
      )
        return json(res, 403, { error: '请从本机工作台操作' })
      const command = object(await readCommand(req, packageUpload))
      const { op } = command
      if (packageUpload !== (op === 'pack' || op === 'supply' || op === 'qa')) throw new Invalid('请核对材料上传入口')
      if ((op === 'qa' || path === '/api/qa-check') && command.instance !== instance)
        throw new Conflict('工作台实例已变化，请重新生成并核对草稿')
      if (stopping) return json(res, 503, { error: '服务正在停止' })
      if (path === '/api/qa-check') return json(res, 200, service.checkQaMaterials(command))
      if (path === '/api/stop') {
        // A confirmation left open across restarts must never stop the next
        // workspace that happens to listen on this port.
        const data = object(command)
        if (Object.keys(data).length !== 1 || data.instance !== instance)
          throw new Conflict('本机服务已变化，请在新管理页重新确认。')
        return close(res)
      }
      return json(res, 200, service.command(command))
    }
    if (req.method === 'GET' && path === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' })
      clients.add(res)
      res.once('close', () => clients.delete(res))
      ping(res)
      return
    }
    if (req.method === 'GET' && (path === '/api/state' || path === '/api/state?trace=1' || path === '/api/state?qa=1')) {
      res.setHeader('X-Collab-Instance', instance)
      if (path === '/api/state?qa=1') return json(res, 200, { ...service.state(), qaProtocol: 3 })
      return json(res, 200, path === '/api/state' ? service.state() : service.trace())
    }
    if (
      req.method === 'GET' &&
      path &&
      /^\/(?:index\.html|(?:assets\/)?[\w-]+\.(?:js|css|svg|woff2|png))?$/.test(path)
    ) {
      const file = path === '/' ? 'index.html' : path.slice(1)
      const dest = join(web, file)
      if (existsSync(dest)) {
        const data = readFileSync(dest)
        res.writeHead(200, { 'Content-Type': mime[file.split('.').at(-1)!] })
        res.end(data)
        return
      }
    }
    json(res, 404, { error: '没有找到该资源' })
  }
  const server = createServer((req, res) => {
    for (const [key, value] of Object.entries(guardHeaders)) res.setHeader(key, value)
    route(req, res).catch((err) => {
      if (res.headersSent) return res.destroy()
      if (err instanceof Conflict || err instanceof Invalid)
        return json(res, err instanceof Conflict ? 409 : 400, { error: err.message })
      console.error('操作异常', err instanceof Error ? err.message : 'unknown')
      json(res, 500, { error: '未确认本次操作，请先重新核对原任务。' })
    })
  })
  function close(reply?: ServerResponse) {
    return stopping ??= shutdown(reply)
  }
  async function shutdown(reply?: ServerResponse) {
    host = ''
    beforeClose?.()
    const stopped = once(server, 'close')
    server.close()
    let success = false
    try {
      await service!.close()
      success = true
    } finally {
      for (const res of clients) res.end(success ? 'event: stopped\ndata: stopped\n\n' : '')
      // server.close waits for this POST too. Flush its acknowledgement only
      // after releasing the workspace, before tearing down other connections.
      if (reply && !reply.destroyed) {
        const sent = once(reply, 'close').catch(() => {})
        reply.setHeader('Connection', 'close')
        if (success) json(reply, 200, { stopped: true })
        else json(reply, 500, { error: '停止未确认，请核对本机服务状态。' })
        await sent
      }
      server.closeAllConnections()
      await stopped
    }
  }
  try {
    // Reserve the actual port before opening either ledger or importing inbox
    // files. A separate preflight check cannot eliminate a concurrent bind.
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    const active = new Service(root, exchange, attempt)
    service = active
    active.on('change', () => {
      for (const res of clients) ping(res)
    })
    await active.start()
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('无法确认端口')
    host = '127.0.0.1:' + address.port
    return {
      url: 'http://' + host,
      service: active,
      onStopping(cleanup: () => void) { beforeClose = cleanup },
      close: () => close()
    }
  } catch (e) {
    if (server.listening) {
      server.close()
      server.closeAllConnections()
    }
    await service?.close()
    throw e
  }
}
