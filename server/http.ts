import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { isUtf8 } from 'node:buffer'
import { Service } from './service.ts'
import { Conflict, Invalid, parseUniqueJson } from './protocol.ts'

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
async function readCommand(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 128 * 1024) throw new Invalid('请求超出 128 KiB')
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  if (!isUtf8(bytes)) throw new Invalid('需要 UTF-8 JSON')
  return parseUniqueJson(bytes.toString())
}

export async function serve(root: string, port = 47831, exchange?: string) {
  let service: Service | undefined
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
    if (req.method === 'POST' && path === '/api/command') {
      if (
        origin !== 'http://' + host ||
        req.headers['x-collab'] !== 'local' ||
        req.headers['content-type']?.split(';')[0] !== 'application/json'
      )
        return json(res, 403, { error: '请从本机工作台操作' })
      const command = await readCommand(req)
      return json(res, 200, service.command(command))
    }
    if (req.method === 'GET' && path === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' })
      clients.add(res)
      res.once('close', () => clients.delete(res))
      ping(res)
      return
    }
    if (req.method === 'GET' && path === '/api/state') return json(res, 200, service.state())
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
  try {
    // Reserve the actual port before opening either ledger or importing inbox
    // files. A separate preflight check cannot eliminate a concurrent bind.
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    const active = new Service(root, exchange)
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
      async close() {
        for (const res of clients) res.end()
        const stopped = once(server, 'close')
        server.close()
        server.closeAllConnections()
        await stopped
        await active.close()
      }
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
