import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Board } from '../shared/model.ts'
import { snapshot as readBoard } from './assist.ts'
import { reference, referenceId } from './context.ts'
import { inspect, type Config } from './instance.ts'
import { readRequest, sha256 } from './pack.ts'
import { hash, requireState } from './protocol.ts'
import { retrospective } from './qa-retro.ts'
import { barkConfig, sameBarkConfig } from './reminders.ts'

export type QaRun = { taskId: string; runId: string; key: string }
type Session = QaRun & {
  planSha: string | null; startedAt: number | null; starts: number
  ending: number; endedAt: number | null; snapshot: string | null
}
const observation = z.strictObject({
  id: reference, actor: z.enum(['dot', 'muse']),
  event: z.enum(['ready', 'started', 'collected', 'review-requested', 'review-received', 'blocked',
    'resumed', 'completed', 'cleanup', 'unverified']),
  reason: z.enum(['environment', 'permission', 'occupied', 'missing', 'version', 'tool', 'delivery',
    'approval', 'unknown']).optional(),
  ref: reference.optional()
})

const info = (path: string) => lstatSync(path, { throwIfNoEntry: false })
export const qaFile = (home: string) => join(home, 'private', 'qa.sqlite')

function workspace(base: string, taskId: string, runId: string, create: boolean): Config {
  const root = join(base, 'qa-runs')
  const home = join(root, hash([referenceId(taskId), referenceId(runId)]))
  for (const dir of [base, root, home, join(home, 'private')]) {
    const st = info(dir)
    if (st) requireState(st.isDirectory(), 'QA 工作区不能是链接或文件')
    else if (create) mkdirSync(dir, { recursive: true, mode: 0o700 })
    else throw new Error('未找到该次尝试，请核对原单号、尝试号和本机工作区')
  }
  return { home, exchange: join(home, 'exchange'), port: 0 }
}

// Keep the run lifecycle independent of the queue writer. In particular, a
// recap must not open Journal, start watchers, scan files or re-arm reminders.
function database(home: string, readOnly: boolean, create = false) {
  const file = qaFile(home)
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const st = info(file + suffix)
    if (st) requireState(st.isFile() && st.nlink === 1, 'QA 记录必须是独立普通文件')
  }
  if (!info(file)) {
    requireState(create, '未找到本轮记录，请核对原单和尝试号')
    requireState(!info(join(home, 'private', 'tasks.sqlite')), '旧工作区缺少 QA 记录，不能接管')
  }
  const db = new DatabaseSync(file, { readOnly, timeout: 25000 })
  try {
    if (create) db.exec(`
      CREATE TABLE IF NOT EXISTS session (
        singleton INTEGER PRIMARY KEY CHECK (singleton=1), taskId TEXT NOT NULL, runId TEXT NOT NULL,
        key TEXT NOT NULL, planSha TEXT, startedAt INTEGER, starts INTEGER NOT NULL DEFAULT 0,
        ending INTEGER NOT NULL DEFAULT 0, endedAt INTEGER, snapshot TEXT
      );
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, at INTEGER NOT NULL, data TEXT NOT NULL);
    `)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function lookup(db: DatabaseSync, taskId: string, runId: string) {
  const row = db.prepare('SELECT * FROM session WHERE singleton=1').get() as Session | undefined
  requireState(row && row.taskId === taskId && row.runId === runId && z.uuid().safeParse(row.key).success,
    '未找到匹配本次原单及尝试号的记录')
  return row
}

export function qaTarget(base: string, pair: string) {
  const parts = pair.split('/')
  requireState(parts.length === 2, '请按 taskId/runId 选择本次 QA 工作区')
  const [taskId, runId] = parts
  const cfg = workspace(base, taskId, runId, false)
  const db = database(cfg.home, true)
  try {
    const run = lookup(db, taskId, runId)
    requireState(!run.ending && run.startedAt, '本次尚未就绪或已结束，不能操作队列')
    return { cfg, key: run.key, taskId, runId, planSha: run.planSha }
  } finally { db.close() }
}

// The detached worker, not its short-lived caller, holds this transaction
// from immediately before opening the queue until the control socket is live.
// A late worker must see an earlier end request even if its parent vanished.
export function lockQaStart(home: string, run: QaRun) {
  const db = database(home, false)
  try {
    db.exec('BEGIN IMMEDIATE')
    const row = lookup(db, run.taskId, run.runId)
    requireState(!row.ending && row.key === run.key, '本次已结束或原记录已变化，取消启动')
    requireState(!row.startedAt || info(join(home, 'private', 'tasks.sqlite')), '上次任务账本丢失，请恢复原工作区')
    return {
      confirm() {
        db.prepare('UPDATE session SET startedAt=coalesce(startedAt,?), starts=starts+1, snapshot=NULL').run(Date.now())
        db.exec('COMMIT')
      },
      close() { if (db.isOpen) db.close() }
    }
  } catch (error) {
    db.close()
    throw error
  }
}

export function freezeRun(home: string, run: QaRun, board: Board) {
  const snapshot = retrospective(board, run.taskId, run.runId, Date.now())
  const db = database(home, false)
  try {
    db.prepare('UPDATE session SET snapshot=? WHERE key=? AND endedAt IS NULL')
      .run(JSON.stringify(snapshot), run.key)
  } finally { db.close() }
}

function archive(row: Session, live?: ReturnType<typeof retrospective>) {
  const handoff = live ?? (row.snapshot ? JSON.parse(row.snapshot) as ReturnType<typeof retrospective> : null)
  return { source: live ? 'live' : handoff ? 'archive' : 'missing', archived: !!row.snapshot && !live,
    openRounds: handoff?.summary.openRounds ?? null, handoff,
    workspace: handoff?.workspace ?? null,
    ...(!handoff && { warning: '没有可核对的停服快照，请保留原账本与原单，不推定交接完成' }) }
}

async function recap(db: DatabaseSync, row: Session, cfg: Config) {
  let live: ReturnType<typeof retrospective> | undefined
  if (!row.endedAt) {
    const state = await inspect(cfg, false, row.key)
    requireState(!row.ending && state.running, '尚未确认结束且无法读取活动快照，请核对 qa status')
    const board = await readBoard(state.url, true)
    const after = await inspect(cfg, false, row.key)
    requireState(after.running && after.url === state.url && board.folder === state.exchange &&
      !lookup(db, row.taskId, row.runId).ending, '本轮状态已变化，请重新查询')
    live = retrospective(board, row.taskId, row.runId, Date.now())
  }
  const events = db.prepare('SELECT at, data FROM events ORDER BY rowid').all().map(item => ({
    at: Number(item.at), ...observation.parse(JSON.parse(String(item.data)))
  }))
  const reasons: Record<string, number> = {}
  for (const item of events) {
    if (item.event !== 'blocked' && item.event !== 'unverified') continue
    const key = item.reason ?? 'unknown'
    reasons[key] = (reasons[key] ?? 0) + 1
  }
  const { taskId, runId, planSha, startedAt, endedAt, starts } = row
  return { ok: true, taskId, runId, planSha, startedAt, endedAt, starts, events, reasons, ...archive(row, live),
    limits: '交接快照只含已登记步骤。事件时间是本机登记时间，原因由记录方提供。对照原单与同次证据分析，不推定业务结论、清场或原生通道状态。' }
}

type Launch = (cfg: Config, run: QaRun) => Promise<{ ok: boolean; started?: boolean; error?: string }>
export async function qaCommand(base: string, verb: string, taskId: string, runId: string,
  options: { planSha?: string; file?: string }, launch: Launch, checkWriter: (home: string) => Promise<void>) {
  const start = verb === 'start', end = verb === 'end', record = verb === 'record'
  const plan = options.planSha ?? null
  requireState(plan === null || sha256.safeParse(plan).success, '计划摘要须为 64 位小写十六进制')
  const cfg = workspace(base, taskId, runId, start)
  const db = database(cfg.home, !start && !end && !record, start)
  try {
    if (start || end) db.exec('BEGIN IMMEDIATE')
    if (start && !db.prepare('SELECT 1 FROM session').get()) {
      const storage = join(cfg.home, 'private')
      requireState(!['tasks.sqlite', 'relay.sqlite', 'owner.sqlite'].some(name => info(join(storage, name))) &&
        !db.prepare('SELECT 1 FROM events LIMIT 1').get(), '旧工作区缺少 QA 记录，不能接管')
      db.prepare('INSERT INTO session(singleton,taskId,runId,key,planSha) VALUES(1,?,?,?,?)')
        .run(taskId, runId, randomUUID(), plan)
    }
    let row = lookup(db, taskId, runId)
    if (verb === 'recap') return await recap(db, row, cfg)
    const run = { taskId, runId, key: row.key }
    const identity = { taskId, runId, planSha: row.planSha }
    if (end) {
      // Persist intent before stopping. Release the transaction so the worker
      // can freeze its last snapshot; interrupted stops are safe to repeat.
      db.exec('UPDATE session SET ending=1; COMMIT')
      await inspect(cfg, true, row.key)
      await checkWriter(cfg.home)
      db.prepare('UPDATE session SET endedAt=? WHERE endedAt IS NULL').run(Date.now())
      row = lookup(db, taskId, runId)
      const { handoff, ...result } = archive(row)
      return { ok: true, taskId, runId, running: false, ended: true, endedAt: row.endedAt, ...result }
    }
    if (start || record) requireState(!row.ending, '本次正在结束或已结束，请核对 qa status 或 qa recap，不要重开')
    if (start) requireState(row.planSha === plan, '计划摘要与首次启动不符，请回原单核对')
    if (start) db.exec('COMMIT')
    // Resolve the event file before inspect changes cwd for the control socket.
    const input = record ? observation.safeParse(readRequest(options.file!, { workspace: cfg })) : undefined
    if (input && !input.success) throw new Error('请使用规定的事件、角色、原因和中性编号，勿附带正文')
    let state = await inspect(cfg, false, row.key)
    let started = false
    if (!state.running && !start) await checkWriter(cfg.home)
    if (start && !state.running) {
      const report = await launch(cfg, run)
      if (!report.ok) return { ...identity, ...report }
      state = await inspect(cfg, false, row.key)
      requireState(state.running && state.listening, '启动未核实，请用 qa status 核对')
      started = !!report.started
    }
    if (start) {
      row = lookup(db, taskId, runId)
      requireState(!row.ending && row.startedAt && state.running, '启动与结束重叠，请核对 qa status')
      requireState(sameBarkConfig(barkConfig(process.env.COLLAB_BARK_REPO, process.env.COLLAB_BLOCKED_AFTER), state.bark),
        '运行中的提醒配置不同，请核对 qa status，不要重开')
    }
    if (input?.success) {
      db.exec('BEGIN IMMEDIATE')
      row = lookup(db, taskId, runId)
      requireState(state.running && row.startedAt && !row.ending, '本轮未运行，不能登记新事件')
      const event = input.data, data = JSON.stringify(event)
      const prior = db.prepare('SELECT data FROM events WHERE id=?').get(event.id)
      requireState(!prior || prior.data === data, '同一事件编号内容不同，请核对原记录')
      if (!prior) db.prepare('INSERT INTO events VALUES(?,?,?)').run(event.id, Date.now(), data)
      db.exec('COMMIT')
      return { ok: true, taskId, runId, id: event.id, recorded: !prior }
    }
    return { ok: !state.running || state.listening, ...identity, home: cfg.home, exchange: cfg.exchange,
      ...state, ...(start && { started }), ending: !!row.ending && !row.endedAt, ended: !!row.endedAt }
  } finally { db.close() }
}
