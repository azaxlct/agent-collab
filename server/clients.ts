import { createInterface } from 'node:readline/promises'
import { parseUniqueJson } from './protocol.ts'
import type { Check } from './preflight.ts'

const fields = {
  open: '先在浏览器中打开专用会话',
  loggedIn: '请在浏览器中登录并核对当前账号',
  dedicated: '尚未确认专用会话',
  background: '先让专用页留在后台',
  idle: '会话仍在处理或空闲状态不明',
  empty: '有草稿或无法确认输入框为空'
}

const roles = ['dot', 'muse'] as const
const label = { dot: 'Dot', muse: 'Muse' }
const maxAge = 120_000
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

// The browser belongs to the operator. Never look into its profile, store a
// login assertion, or turn a readiness check into a permission to send.
export function clientChecks(raw: string, now = Date.now()): Check[] {
  let facts: Record<string, unknown> = {}
  try {
    facts = record(parseUniqueJson(raw))
  } catch {
    // An empty or ambiguous response means unknown for both clients.
  }
  const at = facts.checkedAt
  const fresh = typeof at === 'number' && Number.isSafeInteger(at) && now >= at && now - at < maxAge
  return roles.map((name) => {
    const role = record(facts[name])
    const missing = Object.entries(fields).find(([key]) => role[key] !== true)
    const message = !fresh ? '缺少近期检查，请确认已打开专用页并登录' :
      role.open === undefined ? '尚未核实专用页，请先打开并登录' :
        missing ? missing[1] : '本次观察已确认打开、登录、专用、后台、空闲且无草稿'
    return { name, ok: fresh && !missing, message: label[name] + ' · ' + message }
  })
}

export async function observeClients() {
  if (process.stdin.isTTY) {
    const terminal = createInterface({ input: process.stdin, output: process.stderr })
    const cancel = new AbortController()
    terminal.once('close', () => cancel.abort())
    terminal.once('SIGINT', () => cancel.abort())
    const observations: Record<string, unknown> = { checkedAt: Date.now() }
    try {
      for (const role of roles) {
        const reply = await terminal.question(
          label[role] + ' 专用页已打开、登录账号正确、在后台空闲且没有草稿？[y/N] ',
          { signal: cancel.signal }
        )
        if (/^(y|yes)$/i.test(reply.trim()))
          observations[role] = Object.fromEntries(Object.keys(fields).map((key) => [key, true]))
      }
    } catch {
      return ''
    } finally {
      terminal.close()
    }
    return JSON.stringify(observations)
  }
  return readObservation()
}

export async function readObservation() {
  const timeout = setTimeout(() => process.stdin.destroy(), 5000)
  let raw = ''
  try {
    for await (const chunk of process.stdin.setEncoding('utf8')) {
      raw += chunk
      if (raw.length > 4096) return ''
    }
    return raw
  } catch {
    return ''
  } finally {
    clearTimeout(timeout)
  }
}
