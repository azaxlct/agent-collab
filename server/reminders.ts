import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execa } from 'execa'
import type { Board, Role } from '../shared/model.ts'
import type { EventEmitter } from 'node:events'
import type { Check } from './preflight.ts'

type BoardEvents = EventEmitter & { state(): Board; reconcile(): void }
export type BarkConfig = { seconds: number } & (
  { dryRun: true; repo?: never } | { dryRun?: false; repo: string }
)
export function sameBarkConfig(a?: BarkConfig, b?: BarkConfig) {
  return a?.repo === b?.repo && a?.dryRun === b?.dryRun && a?.seconds === b?.seconds
}
type Source = Role | 'codex' | 'workspace'
type Notice = { kind: 'review' | 'blocked'; source: Source }
type Delivery = Notice & { at: number; state: 'unconfirmed' | 'dispatched' | 'simulated'; runId?: string }
type RecordBook = { seen: string[]; issueSince?: number; lastHook?: number; latest?: Delivery }
type Candidate = Notice & { key: string; due: number }
export type Dispatch = (repo: string, notice: Notice) => Promise<string | undefined>

export function barkConfig(repo?: string, threshold?: string, dryRun = false): BarkConfig | undefined {
  if (!dryRun && !repo && threshold === undefined) return
  const seconds = threshold ?? '180'
  if (!/^[1-9]\d*$/.test(seconds) || !Number.isSafeInteger(Number(seconds)) || Number(seconds) > 2147483)
    throw new Error('--blocked-after 请填 1 至 2147483 的整数秒数')
  if (dryRun) return { dryRun, seconds: Number(seconds) }
  if (!repo || !/^[\w-]+\/[\w.-]+$/.test(repo) || /\/\.{1,2}$/.test(repo))
    throw new Error('请用 --bark OWNER/REPO 指定你有权限的 GitHub 仓库')
  return { repo, seconds: Number(seconds) }
}

// gh uses the operator's normal GitHub CLI account. Never load Bark credentials
// or attach local task metadata to a public workflow run.
const gh = execa({ timeout: 15000, stdin: 'ignore', windowsHide: true,
  env: { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_HOST: 'github.com' } })

export async function checkBark(cfg: BarkConfig): Promise<Check> {
  if (cfg.dryRun) return { name: 'bark', ok: true, message: '本地提醒演练，不连接 GitHub 或 Bark' }
  try {
    const { stdout } = await gh('gh', ['api', 'repos/' + cfg.repo + '/actions/workflows/bark.yml', '--jq', '.state'])
    if (stdout === 'active') return { name: 'bark', ok: true, message: 'Bark 工作流已启用，未试发' }
  } catch { /* The CLI error can contain machine-specific details. */ }
  return { name: 'bark', ok: false, message: '请检查 GitHub CLI、gh auth status、网络及目标仓库的 bark.yml 工作流' }
}

export const dispatch: Dispatch = async (repo, { kind, source }) => {
  const { stdout } = await gh('gh', ['workflow', 'run', 'bark.yml', '-R', 'github.com/' + repo,
    '-f', 'kind=' + kind, '-f', 'source=' + source])
  return stdout.match(/\/actions\/runs\/(\d+)/)?.[1]
}

function candidates(board: Board, seconds: number, book: RecordBook, now: number) {
  const delay = seconds * 1000
  const items: Candidate[] = []
  if (!board.listening || board.problems.length > 0) {
    book.issueSince ??= now
    items.push({ key: 'workspace', kind: 'blocked', source: 'workspace', due: book.issueSince + delay })
  } else delete book.issueSince
  for (const task of board.tasks) {
    const m = task.materials
    const missing = m?.files.some(f => ['missing', 'collected', 'unreadable'].includes(f.state))
    if (m?.independent && m.expected && !m.released && ['sent', 'held'].includes(task.status)) {
      // A hold or a repair changes the task version without asking for a
      // second release. Keep the same reminder across restarts and pauses.
      items.push({ key: task.id + ':release:' + m.expected.at, kind: 'review', source: 'workspace',
        due: task.status === 'held' || board.paused ? Infinity : now })
      if (task.status === 'sent') continue
    }
    if (!['held', 'review', 'sent', 'receipt'].includes(task.status) &&
      !(task.status === 'pending' && missing)) continue
    const hold = task.status === 'held' ? task.holdInfo : undefined
    const key = [task.id, task.status, hold?.version ?? task.version].join(':')
    // Until a request is actually sent, the other party has nothing to act on.
    let source: Source = 'workspace'
    if (task.status === 'sent' && !missing) source = task.to
    if (task.status === 'receipt' && task.receiptDelivery === 'sent') source = task.from
    items.push({
      key, source: hold?.approval ?? source, kind: hold?.approval ? 'review' : 'blocked',
      due: hold?.approval ? now : board.paused ? Infinity : (hold?.since ?? task.updatedAt) + delay
    })
  }
  return items
}

// Owned by the single workspace writer. Keep notification bookkeeping separate
// from queue revisions, so sending a reminder cannot grant or revoke a click.
export class Reminders {
  readonly config: BarkConfig
  readonly #file: string
  readonly #send: Dispatch
  #book: RecordBook = { seen: [] }
  #timer?: NodeJS.Timeout
  #service?: BoardEvents
  #closed = false
  #fault = false
  #waiting = 0

  constructor(home: string, config: BarkConfig, send: Dispatch = dispatch) {
    this.config = config
    this.#file = join(home, 'private', config.dryRun ? 'reminders.dry-run.json' : 'reminders.json')
    this.#send = send
    try {
      const st = lstatSync(this.#file, { throwIfNoEntry: false })
      if (!st) return
      if (!st.isFile() || st.nlink !== 1) throw new Error()
      const data = JSON.parse(readFileSync(this.#file, 'utf8'))
      if (!Array.isArray(data.seen) || data.seen.some((v: unknown) => typeof v !== 'string') ||
          (data.issueSince !== undefined && !Number.isSafeInteger(data.issueSince)) ||
          (data.lastHook !== undefined && !Number.isSafeInteger(data.lastHook))) throw new Error()
      this.#book = data
    } catch {
      this.#fault = true
    }
  }

  state() {
    return { ...this.config, fault: this.#fault, waiting: this.#waiting, latest: this.#book.latest }
  }

  // Save before dispatch. If the process or network dies after sending, the
  // outcome is unknown. Never repeat it automatically on the next scan.
  #save() {
    const temp = this.#file + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temp, JSON.stringify(this.#book), { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temp, this.#file)
      return true
    } catch {
      this.#fault = true
      try { rmSync(temp, { force: true }) } catch { /* preserve the original */ }
      return false
    }
  }

  #notify(notice: Notice) {
    const latest: Delivery = { ...notice, at: Date.now(), state: this.config.dryRun ? 'simulated' : 'unconfirmed' }
    this.#book.latest = latest
    if (!this.#save() || this.config.dryRun) return
    void this.#send(this.config.repo, notice).then((runId) => {
      if (this.#closed || this.#fault || this.#book.latest !== latest) return
      latest.state = 'dispatched'
      if (runId) latest.runId = runId
      this.#save()
    }).catch(() => { /* leave the durable unconfirmed marker */ })
  }

  // A Codex permission hook has no reliable task mapping. It can signal the
  // operator, but must never mutate an arbitrary task or decide a permission.
  permission() {
    if (this.#closed || this.#fault) return
    const now = Date.now()
    const last = this.#book.lastHook
    if (last !== undefined && now >= last && now - last < 30000) return
    this.#book.lastHook = now
    this.#notify({ kind: 'review', source: 'codex' })
  }

  start(service: BoardEvents) {
    this.#service = service
    service.on('reconciled', this.#refresh)
    this.#refresh()
  }

  #refresh = () => {
    if (!this.#service || this.#closed || this.#fault) return
    this.update(this.#service.state())
  }

  #deadline = () => {
    // A timer can run before the native event for an already published receipt.
    // Only deadlines request a scan. The reconciled event then reads the new state.
    if (!this.#closed && !this.#fault) this.#service?.reconcile()
  }

  update(board: Board) {
    if (this.#closed || this.#fault) return
    clearTimeout(this.#timer)
    const before = JSON.stringify(this.#book)
    const now = Date.now()
    const items = candidates(board, this.config.seconds, this.#book, now)
    const sent = new Set(this.#book.seen)
    this.#book.seen = []
    const due = new Map<string, { notice: Notice; keys: string[] }>()
    let next = Infinity
    this.#waiting = 0
    for (const { key: step, kind, source, due: at } of items) {
      // A confirmed approval can follow a timeout on the same hold. Migrate
      // untyped records to the current kind without replaying old alerts.
      const key = step + ':' + kind
      if (sent.has(key) || sent.has(step)) {
        this.#book.seen.push(key)
        continue
      }
      if (at > now) {
        if (Number.isFinite(at)) this.#waiting++
        next = Math.min(next, at)
        continue
      }
      const group = kind + ':' + source
      const batch = due.get(group)
      if (batch) batch.keys.push(key)
      else due.set(group, { notice: { kind, source }, keys: [key] })
    }
    if (due.size) {
      // A crash while sending one group must not silence the remaining groups.
      for (const { notice, keys } of due.values()) {
        if (this.#fault || this.#closed) break
        this.#book.seen.push(...keys)
        this.#notify(notice)
      }
    } else if (before !== JSON.stringify(this.#book)) this.#save()
    if (Number.isFinite(next)) {
      this.#timer = setTimeout(this.#deadline, Math.min(2147483647, next - now))
      this.#timer.unref()
    }
  }

  close() {
    this.#closed = true
    clearTimeout(this.#timer)
    this.#service?.off('reconciled', this.#refresh)
  }
}
