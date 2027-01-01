import { watch, type FSWatcher } from 'chokidar'
import { EventEmitter, once } from 'node:events'
import { Queue } from './queue.ts'
import type { Board } from '../shared/model.ts'
import { Conflict } from './protocol.ts'
import type { Attempt } from './context.ts'

export class Service extends EventEmitter {
  readonly #queue: Queue
  readonly #watcher: FSWatcher
  #failure = ''
  #snapshot!: Board
  #next?: NodeJS.Timeout
  #queued?: NodeJS.Immediate
  #closed = false
  #ready = false
  constructor(root: string, exchange?: string, attempt?: Attempt) {
    super()
    this.#queue = new Queue(root, Date.now, exchange, attempt)
    this.#watcher = watch(this.#queue.exchange.folder, {
      backend: 'native',
      depth: 0,
      ignoreInitial: true,
      followSymlinks: false,
      usePolling: false,
      awaitWriteFinish: false,
      atomic: false
    })
    this.#watcher.on('error', () => this.#stopWatching('无法监看目录。请检查权限并重启本机服务。'))
    this.#watcher.on('all', (event, file) => {
      if (event === 'unlinkDir' && file === this.#queue.exchange.folder) {
        this.#stopWatching('共享目录已移除，请核对原目录后重启。')
      } else if (
        (file.endsWith('.json') || file.endsWith('.result.part') || file.endsWith('.receipt.part') ||
          (file.includes('.asset-') && file.endsWith('.bin'))) &&
        this.#ready && !this.#closed && !this.#queued
      ) {
        this.#queued = setImmediate(() => {
          this.#queued = undefined
          this.#scan()
        })
      }
    })
  }
  async start() {
    // Subscribe before scanning. Changes racing startup are either in this scan
    // or delivered through the already-attached native event handlers.
    await once(this.#watcher, 'ready')
    if (this.#failure) throw new Error(this.#failure)
    if (this.#watcher.options.usePolling) throw new Error('文件后端不能是轮询模式')
    this.#ready = true
    this.#scan()
  }
  #stopWatching(reason: string) {
    this.#failure = reason
    clearTimeout(this.#next)
    // A database error may itself have triggered this path. Never try to
    // rebuild the view from the broken database, or show a stale prompt.
    if (this.#ready && !this.#closed && this.#snapshot) {
      this.#snapshot = {
        ...this.#snapshot,
        listening: false,
        tasks: this.#snapshot.tasks.map((task) => ({ ...task, prompt: '' })),
        problems: [
          { file: '文件监听', reason },
          ...this.#snapshot.problems.filter((p) => p.file !== '文件监听')
        ]
      }
      this.emit('reconciled')
      this.emit('change')
    }
  }
  #scan() {
    if (this.#failure || this.#closed) return
    try {
      this.#queue.scan()
      this.#refresh()
    } catch (e) {
      if (!this.#snapshot) throw e
      this.#stopWatching('对账未完成，请检查数据目录和可用磁盘空间后重启。')
    }
  }
  #refresh() {
    const before = this.#snapshot
    const board = this.#queue.board(!this.#failure)
    if (this.#failure) board.problems.unshift({ file: '文件监听', reason: this.#failure })
    this.#snapshot = board
    // A manual scan after sleep can discover an overdue reminder even when
    // no task version changed. Keep the SSE change stream free of duplicates.
    this.emit('reconciled')
    clearTimeout(this.#next)
    const deadlines = board.tasks
      .filter((t) => !t.result && ['pending', 'held', 'sent', 'review'].includes(t.status))
      .map((t) => t.expiresAt)
    const soonest = deadlines.reduce((a, b) => Math.min(a, b), Infinity)
    if (Number.isFinite(soonest) && !this.#failure && !board.problems.some((p) => p.file === '工作区')) {
      // One deadline for the next expiry. Never schedule periodic inbox scans.
      this.#next = setTimeout(() => this.#scan(), Math.max(1, soonest - Date.now()))
      this.#next.unref()
    }
    if (
      before &&
      (before.revision !== board.revision ||
        JSON.stringify(before.problems) !== JSON.stringify(board.problems) ||
        // A partial file can hide a manual prompt without editing the ledger.
        board.tasks.some((task, i) => !!task.prompt !== !!before.tasks[i]?.prompt ||
          task.pendingWrite !== before.tasks[i]?.pendingWrite))
    )
      this.emit('change')
  }
  state() {
    return this.#snapshot
  }
  checkQaMaterials(data: Record<string, unknown>) {
    if (this.#failure || this.#closed) throw new Conflict('请先核对本机工作台')
    // No scan, queue command, SSE emission or reminder refresh for a preview.
    return this.#queue.checkQaMaterials(data)
  }
  trace(): Board {
    // Read the same snapshot used by the UI. Never rescan files, re-arm a
    // delivery or refresh notification timers for a diagnostic query.
    return { ...this.#snapshot, diagnostics: this.#queue.diagnostics() }
  }
  reconcile() {
    if (this.#closed) return
    // Once monitoring fails, keep the fault deadline without touching the failed queue.
    if (this.#failure) this.emit('reconciled')
    else this.#scan()
  }
  command(value: unknown) {
    if (this.#failure) throw new Conflict(this.#failure)
    try {
      this.#queue.command(value, true)
    } finally {
      try {
        this.#refresh()
      } catch {
        this.#stopWatching('无法核对账本，请检查数据目录后重启。')
        throw new Conflict(this.#failure)
      }
    }
    return this.state()
  }
  async close() {
    if (this.#closed) return
    this.#closed = true
    clearImmediate(this.#queued)
    clearTimeout(this.#next)
    try {
      await this.#watcher.close()
    } finally {
      this.#queue.close()
    }
  }
}
