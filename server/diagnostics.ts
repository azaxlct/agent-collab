import type { Observation } from '../shared/model.ts'
import { Conflict, type Invalid } from './protocol.ts'
import type { Entry, Journal } from './journal.ts'

// Only select known actions and previously disclosed file keys. Never write
// raw command fields, the error object, paths, or candidate answers to a log.
const operations = new Set([
  'read', 'unreadable', 'expect', 'release', 'restore-file', 'request-supplement',
  'hold', 'resume', 'prepare', 'sent', 'complete', 'accept', 'reject', 'reset',
  'receive', 'claim', 'begin', 'approval', 'gate', 'verify', 'receipt-gate',
  'receipt-verify', 'receipt-sent', 'resume-receipt', 'resume-pending', 'resume-unstarted'
])

function append(db: Journal, row: Entry, at: number, operation: string, code: string, key?: string) {
  const t = row.task
  const log = row.diagnostics ??= { events: [] }
  const last = log.events.at(-1)
  if (last && last.version === t.version && last.operation === operation &&
    last.code === code && last.key === key && operation !== 'files') {
    last.lastAt = at
    last.repeats = (last.repeats ?? 0) + 1
  } else {
    if (log.events.length >= 100) {
      const i = log.events.findIndex(e => !isOpen(e))
      log.events.splice(i, 1)
      log.truncated = true
    }
    log.events.push({ at, version: t.version, phase: t.previous ?? t.status, operation, code, ...(key && { key }) })
  }
  db.save(row, false)
}

export function recordRetry(db: Journal, row: Entry, at: number, code: 'same-round' | 'same-request' | 'different-request') {
  if (row.task.context) append(db, row, at, 'create', code)
}

export function recordRejected(db: Journal, data: Record<string, unknown>, at: number, error: Conflict | Invalid) {
  const op = data.op === 'assist' ? data.stage :
    data.op === 'action' || data.op === 'material' ? data.action : undefined
  const operation = data.op === 'supply' ? 'supply' : op
  if (typeof operation !== 'string' || (data.op !== 'supply' && !operations.has(operation))) return
  if (typeof data.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(data.id)) return
  // Read the committed copy: a rejected multi-file request may have mutated
  // the caller's working copy before discovering a mismatch in a later item.
  const row = db.get(data.id)
  if (!row?.task.context || row.task.id !== data.id) return
  // Only report the gate that actually refused the command. E.g. a draft
  // digest was never checked if a pending writer blocked the operation first.
  const issue = error instanceof Conflict ? error : undefined
  const key = row.task.materials?.files.find(f => f.key === issue?.key)?.key
  append(db, row, at, operation, issue?.code ?? 'not-confirmed', key)
}

function isOpen(e: Observation) {
  return e.operation === 'files' && e.recoveredAt === undefined && e.supersededAt === undefined
}

export function incident(log?: { events: Observation[] }) {
  return log?.events.findLast(isOpen)
}

// A scan may run many times while a file is absent. Retain a single interval
// until a complete successful reconciliation, including across process exits.
export function trackFiles(db: Journal, prior: Entry, problem: string | undefined, at: number) {
  if (!prior.task.context || (!problem && !incident(prior.diagnostics))) return
  const row = db.get(prior.task.id)!
  const open = incident(row.diagnostics)
  if (!problem) {
    if (!open || row.publishing?.length) return
    open.recoveredAt = at
    db.save(row, false)
    return
  }
  const item = row.task.materials?.files.find(f => f.file === problem)
  const code = row.publishing?.includes(problem) ? 'publication-interrupted' :
    problem.endsWith('.result.json') ? 'result-conflict' :
    problem.endsWith('.receipt.json') ? 'receipt-conflict' :
    item ? 'asset-conflict' : 'file-check-failed'
  if (open) {
    if (open.code === code && open.key === item?.key) return
    // A different failure can prevent rechecking the previous file. We
    // know when the observed cause changed, not that the first was fixed.
    open.supersededAt = at
  }
  append(db, row, at, 'files', code, item?.key)
}
