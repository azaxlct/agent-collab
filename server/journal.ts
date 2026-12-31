import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { Diagnostics, Material, Task } from '../shared/model.ts'
import { Relay } from './relay.ts'
import { requireState } from './protocol.ts'

export interface Entry {
  task: Task
  // Only task is exposed to the management page. Never copy sealed metadata
  // or the private retry digest into the public task or its activity log.
  sealed?: Material[]
  packageDigest?: string
  publishing?: string[]
  diagnostics?: Diagnostics
  qaSupply?: { pair: string; reportKey?: string; projectionKey?: string }
  inputPublished: boolean
  resultPublished: boolean
  receiptPublished: boolean
  earlyReceipt?: boolean
  stagedReceipt?: { decision: 'accept' | 'reject'; reason: string }
  relayId?: string
  attempted?: boolean
  receiptFolder?: string
  receiptRechecked?: boolean
  acknowledged?: boolean
  replied?: boolean
  retired?: boolean
}

// Only one writer may watch a workspace. A separate SQLite connection holds a
// process lock that is released even on abrupt termination, without a stale PID.
export class Journal {
  #lock: DatabaseSync
  #db: DatabaseSync
  readonly relay: Relay
  constructor(dir: string, now: () => number) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    requireState(lstatSync(dir).isDirectory(), '私有数据目录不能是链接')
    const lock = join(dir, 'owner.sqlite'),
      app = join(dir, 'tasks.sqlite'),
      relay = join(dir, 'relay.sqlite')
    for (const p of [lock, app, relay]) {
      if (existsSync(p))
        requireState(lstatSync(p).isFile() && lstatSync(p).nlink === 1, '数据库必须是独立普通文件')
    }
    this.#lock = new DatabaseSync(lock)
    try {
      this.#lock.exec('BEGIN EXCLUSIVE')
    } catch {
      this.#lock.close()
      throw new Error('此工作区已在使用，不能同时启动两个实例')
    }
    let db: DatabaseSync | undefined
    try {
      const existing = existsSync(app) || existsSync(relay)
      if (existing && (!existsSync(app) || !existsSync(relay)))
        throw new Error('数据库不完整，请先恢复完整工作区')
      db = this.#db = new DatabaseSync(app)
      db.exec('PRAGMA synchronous=FULL')
      // An empty replacement file is a valid *new* SQLite database. Never
      // initialize over an existing workspace and replay its inbox as new.
      if (existing) {
        const ledger = this.settings()?.ledger
        requireState(typeof ledger === 'string' && ledger.length > 0, '缺少中继身份，请先恢复完整工作区')
        db.prepare('SELECT id,data FROM tasks LIMIT 1').get()
      } else
        db.exec(`
        CREATE TABLE settings (singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          paused INTEGER NOT NULL, revision INTEGER NOT NULL, ledger TEXT);
        INSERT INTO settings VALUES(1,0,0,NULL);
        CREATE TABLE tasks (id TEXT PRIMARY KEY COLLATE NOCASE, data TEXT NOT NULL);`)
      this.relay = new Relay(relay, now, this.settings().ledger ?? undefined)
      db.prepare('UPDATE settings SET ledger=? WHERE singleton=1').run(this.relay.ledgerId)
    } catch (e) {
      db?.close()
      this.#lock.close()
      throw e
    }
  }
  settings() {
    return this.#db.prepare('SELECT * FROM settings').get() as {
      revision: number
      paused: number
      ledger: string | null
    }
  }
  setPause(paused: boolean) {
    this.#db.prepare('UPDATE settings SET paused=?,revision=revision+1').run(+paused)
  }
  load() {
    return this.#db
      .prepare('SELECT data FROM tasks')
      .all()
      .map((r) => JSON.parse(String(r.data)) as Entry)
  }
  get(id: string) {
    const r = this.#db.prepare('SELECT data FROM tasks WHERE id=?').get(id)
    return r ? (JSON.parse(String(r.data)) as Entry) : undefined
  }
  asset(id: string, key: string): Buffer {
    const row = this.#db.prepare('SELECT bytes FROM assets WHERE task=? AND name=?').get(id, key)
    requireState(row?.bytes instanceof Uint8Array, '材料原件缺失，请核对工作区备份')
    return Buffer.from(row.bytes)
  }
  // The same record commits the state transition and outstanding relay/file
  // work. Reconciliation repeats only unconfirmed, idempotent local effects.
  save(entry: Entry, changed = true, assets?: Map<string, Buffer>) {
    const json = JSON.stringify(entry)
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      // Commit the immutable bytes and their publication intent together.
      // Ordinary text workspaces need no migration or extra files.
      if (assets?.size) {
        this.#db.exec(`CREATE TABLE IF NOT EXISTS assets (
          task TEXT NOT NULL, name TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(task,name))`)
        const insert = this.#db.prepare('INSERT INTO assets VALUES(?,?,?)')
        for (const [key, bytes] of assets) insert.run(entry.task.id, key, bytes)
      }
      this.#db
        .prepare('INSERT INTO tasks VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
        .run(entry.task.id, json)
      if (changed) this.#db.exec('UPDATE settings SET revision=revision+1')
      this.#db.exec('COMMIT')
    } catch (e) {
      this.#db.exec('ROLLBACK')
      throw e
    }
  }
  close() {
    this.relay.close()
    this.#db.close()
    this.#lock.close()
  }
}
