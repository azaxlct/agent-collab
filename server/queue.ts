import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import type { ApprovalSource, Board, Role, Status, Task, TaskContext } from '../shared/model.ts'
import { checkParent, sameAttempt, validateDraft, type Attempt } from './context.ts'
import { directoryKey, Exchange, requirePortableId } from './files.ts'
import { Journal, type Entry } from './journal.ts'
import { canComplete, canPrepare, hasReadActivity } from '../shared/attention.ts'
import { recordRejected, recordRetry, trackFiles } from './diagnostics.ts'
import {
  instructions, preparePack, publicMaterials, publishedNames, reconcileFiles,
  recordMaterial, restoreFile, scheduleFiles, supply
} from './materials.ts'
import { bindQaPack, confirmQaSupply, inspectQaSupply, inspectReadPair, inspectReturn } from './qa-supply.ts'
import {
  Invalid,
  Conflict,
  assignment,
  content,
  decisionReasonLimit,
  resultDigest,
  inputText,
  object,
  parse,
  request,
  requireState,
  taskId
} from './protocol.ts'

const day = 86_400_000
const active = new Set<Status>(['pending', 'review', 'sent', 'held'])
const reason = (e: unknown) => (e instanceof Error ? e.message : '无法核对，请重试')
const json = (obj: unknown) => JSON.stringify(obj, null, 2) + '\n'
const phase = (t: Task) => t.previous ?? t.status

export class Queue {
  readonly exchange: Exchange
  readonly #attempt?: Attempt
  readonly #db: Journal
  readonly #now: () => number
  #issues = new Map<string, string>()
  // Kept only in memory. A restart, another change, or a second attempt
  // invalidates the opportunity to submit. The durable task stays in review.
  #armed?: { id: string; version: number; revision: number; at: number }
  constructor(root: string, now = Date.now, exchange = resolve(root, 'exchange'), attempt?: Attempt) {
    this.#attempt = attempt
    this.#now = now
    this.exchange = new Exchange(exchange)
    const storage = resolve(root, 'private')
    mkdirSync(storage, { recursive: true, mode: 0o700 })
    const sharedPath = directoryKey(realpathSync.native(exchange))
    const privatePath = directoryKey(realpathSync.native(storage))
    requireState(
      !sharedPath.startsWith(privatePath) && !privatePath.startsWith(sharedPath),
      '共享目录与私有目录不得重叠'
    )
    if (
      !existsSync(resolve(root, 'private', 'tasks.sqlite')) &&
      this.exchange.list().some((f) => f.endsWith('.input.json'))
    ) {
      throw new Error('共享目录已有输入快照，但任务库缺失。请先恢复完整工作区，不能重新导入。')
    }
    this.#db = new Journal(resolve(root, 'private'), now)
    // A restored ledger may be internally valid yet belong to another run.
    // Check before the first scan can publish an outstanding file.
    if (attempt) {
      try {
        requireState(this.#db.load().every(({ task }) => task.context && sameAttempt(task.context, attempt)),
          '任务账本与 QA 原单或尝试号不符，请核对同一时点的完整备份')
      } catch (error) {
        this.#db.close()
        throw error
      }
    }
  }
  close() {
    this.#db.close()
  }
  #record(row: Entry, message: string, at = this.#now(),
    event: Omit<Task['history'][number], 'at' | 'message'> = {}, assets?: Map<string, Buffer>) {
    const t = row.task
    // A late result or staged decision can change a held task's version.
    // Keep the original hold until it ends, including on legacy records.
    if (t.status === 'held') t.holdInfo ??= { version: t.version, since: t.updatedAt }
    else delete t.holdInfo
    t.updatedAt = at
    t.version++
    t.history.push({ at: t.updatedAt, message, ...(t.context && { phase: phase(t) }), ...event })
    this.#db.save(row, true, assets)
  }
  #checkParent(context: TaskContext, from: Role) {
    if (!context.parentId) return
    const id = context.parentId
    checkParent(context, from, this.#db.get(id)?.task)
    requireState(!this.#blocked(id) && !this.#writeInProgress(id),
      '上轮或更早的材料异常、正在写入或未核清，请先核对原单')
  }
  #add(id: string, data: Record<string, unknown>, source: string, context?: TaskContext,
    pack?: ReturnType<typeof preparePack> & { qaSupply?: Entry['qaSupply'] }) {
    requireState(!this.#attempt || (context && sameAttempt(context, this.#attempt)),
      '专用工作区只能关联本次 QA 原单和尝试号')
    const prior = this.#db.get(id)
    const base = request(id, data, context, pack ? prior?.task.packageId ?? randomUUID() : undefined)
    requireState(!context?.parentExpectedHash || !pack?.materials.independent,
      '引用原预期只能建普通补正单，不能同时要求新的独立推导')
    if (prior) {
      const same = prior.task.inputHash === base.inputHash && prior.packageDigest === pack?.packageDigest
      if (context && prior.task.id === id)
        recordRetry(this.#db, prior, this.#now(), same ? 'same-request' : 'different-request')
      requireState(same,
        '编号已存在，内容或方向不同。请保留原件，改用新编号'
      )
      return
    }
    requirePortableId(id)
    if (pack) {
      requireState(!this.#db.settings().paused && !this.#blocked(id),
        '工作区暂停或已存在同号文件，请先核对')
    }
    if (context) {
      // The workspace has one synchronous writer. Reuse its durable records
      // instead of a second mapping that could be lost on restart.
      const duplicate = this.#db.load().find(({ task: { context: c } }) =>
        c && sameAttempt(c, context) && c.round === context.round)
      if (duplicate) {
        recordRetry(this.#db, duplicate, this.#now(), 'same-round')
        throw new Conflict('本轮已有任务，请核对原编号 ' + duplicate.task.id)
      }
      if (context.round > 1) requireState(!this.#db.settings().paused, '工作区已暂停，不能创建下一轮')
      this.#checkParent(context, base.from)
    }
    // Identical text tasks can have identical hashes in different workspaces.
    // A reply already here before creation cannot belong to this new task.
    requireState(!this.#blocked(id) && !this.exchange.hasReplyFiles(id),
      '存在同号回件、在途写入或工作区异常，请先核对原件和工作区备份')
    const now = this.#now()
    const path = join(this.exchange.folder, id)
    requireState(!existsSync(path + '.input.json'), '已有输入原件但缺少对应任务，请先核对工作区备份')
    const task: Task = {
      ...base,
      status: 'pending',
      previous: null,
      reason: '',
      createdAt: now,
      updatedAt: now,
      version: 0,
      expiresAt: now + day,
      inputFile: path + '.input.json',
      resultFile: path + '.result.json',
      result: null,
      resultHash: null,
      prompt: '',
      history: []
    }
    const row: Entry = { task, inputPublished: false, resultPublished: false, receiptPublished: false }
    if (pack) {
      row.packageDigest = pack.packageDigest
      if (pack.qaSupply) row.qaSupply = pack.qaSupply
      row.sealed = pack.sealed
      task.materials = pack.materials
      scheduleFiles(row, task.materials.files)
    }
    this.#record(row, source, now, {}, pack?.assets)
  }
  #materials(data: Record<string, unknown>, qa: boolean) {
    const id = taskId(data.id), row = this.#db.get(id)
    requireState(row && row.task.id === id && row.task.materials, '请核对材料任务编号')
    const t = row.task
    requireState(t.version === data.version, '任务已更新，请先核对最新状态', 'stale-version')
    requireState(!this.#db.settings().paused, '工作区已暂停', 'paused')
    requireState(!this.#writeInProgress(id), '同号文件正在写入', 'write-in-progress')
    const at = this.#now()
    if (data.op === 'material' && data.action === 'restore-file') {
      requireState(!this.#issues.has('工作区'), '工作区有异常，请先核对')
      requireState(t.status !== 'expired' && t.status !== 'cancelled', '已撤回或过期，不能恢复发布')
      const key = restoreFile(row, data.key, this.exchange)
      return this.#record(row, '已登记恢复缺失原件 ' + key, at, { action: 'restore-file', key })
    }
    requireState(!this.#blocked(id), '材料或原单异常，请保留原件并核对', 'files-unresolved')
    requireState(t.status !== 'held', '材料单已暂停，请核对原单', 'held')
    if (data.op === 'supply') {
      requireState(t.status === 'pending' || t.status === 'sent', '仅可在待处理或等待结果时补交缺件')
      // With only one role recorded, no other slot has an established
      // meaning yet. Resolve the pair before accepting generic extras.
      requireState(qa || !row.qaSupply || (row.qaSupply.reportKey && row.qaSupply.projectionKey),
        '本单 QA 配对尚未完成，请先用 qa-draft 核对另一件，再补交其他材料')
      const check = qa && inspectQaSupply(row, data.batch, this.#db, this.exchange)
      const assets = supply(row, data.files, at)
      const keys = [...assets.keys()]
      if (check) row.qaSupply = confirmQaSupply(check, assets)
      return this.#record(row, '已补交材料 ' + keys.join('、'), at, { action: 'supply', keys }, assets)
    }
    requireState(t.status === 'sent', '仅可在已发送且未暂停时登记材料复核')
    const { message, event } = recordMaterial(row, data, at)
    this.#record(row, message, at, event)
  }
  #finish(row: Entry, raw: unknown, file: boolean) {
    const t = row.task
    const result = content(raw, '处理结果')
    requireState(['pending', 'sent', 'review'].includes(phase(t)), '当前任务不接收新结果，请核对原件')
    requireState(canComplete(t), '材料尚未全部验读或独立复核未完成，不能交付')
    t.result = result
    t.resultHash = resultDigest(t, result)
    // An incoming result does not release a hold and cannot trigger a new send.
    if (t.status === 'held') t.previous = 'receipt'
    else {
      t.status = 'receipt'
      t.reason = ''
    }
    row.resultPublished = file
    this.#record(row, file ? '已从共享目录收取结果，等待签收' : '已人工登记结果，等待签收')
  }
  #decision(row: Entry, verdict: unknown, note: unknown, file: boolean) {
    const t = row.task
    requireState(t.status === 'receipt', '请先恢复任务并核对结果')
    if (verdict !== 'accept' && verdict !== 'reject')
      throw new Invalid('签收决定必须为 accept 或 reject')
    const decision = content(note, '决定理由', decisionReasonLimit)
    t.status = verdict === 'accept' ? 'accepted' : 'rejected'
    t.reason = decision
    row.receiptPublished = file
    this.#record(
      row,
      (file ? '共享目录' : '管理页') + (verdict === 'accept' ? '签收' : '拒收') + ' · ' + decision
    )
  }
  #blocked(id: string) {
    const prefix = id.toLowerCase() + '.'
    return (
      this.#issues.has('工作区') ||
      Array.from(this.#issues.keys()).some((f) => f.toLowerCase().startsWith(prefix))
    )
  }
  #hold(row: Entry, reason: unknown, approval?: ApprovalSource) {
    const t = row.task
    requireState(['pending', 'review', 'sent', 'receipt'].includes(t.status), '此状态不能暂停')
    t.reason = content(reason, '暂停原因', 500)
    t.previous = t.status
    t.status = 'held'
    const since = this.#now()
    t.holdInfo = { version: t.version + 1, since, ...(approval && { approval }) }
    this.#record(row, '已暂停 · ' + t.reason, since, approval ? { source: approval } : {})
  }
  #approval(row: Entry, source: unknown) {
    if (source !== 'codex' && source !== 'dot' && source !== 'muse')
      throw new Invalid('审核来源只能是 codex、dot 或 muse')
    const t = row.task
    const message = { codex: 'Codex', dot: 'Dot', muse: 'Muse' }[source] + ' 需要本人审核'
    if (t.status !== 'held') return this.#hold(row, message, source)
    const hold = t.holdInfo ??= { version: t.version, since: t.updatedAt }
    if (hold.approval === source) return
    requireState(!hold.approval, '已有其他审核来源，请核对原任务')
    hold.approval = source
    this.#record(row, message, this.#now(), { source })
  }
  #writeInProgress(id: string) {
    try {
      return this.exchange.hasPendingWrite(id)
    } catch {
      // A missing permission is not proof that a previous writer is idle.
      return true
    }
  }
  #stopUnsafeDelivery(verifiedId?: string) {
    const armed = this.#armed
    const id = verifiedId ?? armed?.id
    if (!id) return
    const row = this.#db.get(id)
    const receiptStage = verifiedId ? 'verified' : 'review'
    // Recording an early receipt itself bumps the version. Check for an
    // incident before dropping the guard if the same step is still pending.
    if (
      !row ||
      (row.task.status !== 'review' &&
        !(row.task.status === 'receipt' && row.task.receiptDelivery === receiptStage))
    ) {
      this.#armed = undefined
      return
    }
    // File errors are transient scan results. A later clean scan must not
    // restore a pending click, even when the offending file has disappeared.
    const text = this.#blocked(id)
      ? '登记后发现工作区或本单文件异常，请先核对原件和会话'
      : this.#writeInProgress(id)
        ? '登记后发现同号文件正在写入或状态不明，禁止重投'
        : ''
    if (text || row.task.version !== armed?.version) this.#armed = undefined
    if (text) this.#hold(row, text)
  }
  // Only expose the reason a draft cannot be reused. The original path
  // stays private and a clean record never proves the operator did not click.
  #receiptDraftBlock(row: Entry): Task['receiptDraftBlocked'] {
    if (row.receiptRechecked) return 'already-rechecked'
    if (row.receiptFolder !== directoryKey(this.exchange.folder)) return 'folder-unverified'
  }
  #assist(data: Record<string, unknown>, listening: boolean) {
    const id = taskId(data.id),
      row = this.#db.get(id)
    requireState(
      row && row.task.id === id && row.task.version === data.version,
      '请核对任务号和当前版本', 'stale-version'
    )
    const t = row.task
    const recheck = data.stage === 'resume-receipt'
    const resume = data.stage === 'resume-pending' || recheck
    const receipt = recheck || data.stage === 'receipt-gate' || data.stage === 'receipt-verify'
    const verify = data.stage === 'verify' || data.stage === 'receipt-verify'
    requireState(resume || receipt || verify || data.stage === 'gate', '请使用受支持的核对步骤')
    if (recheck) {
      requireState(
        t.status === 'held' && t.previous === 'receipt' && t.receiptDelivery === 'verified' &&
          !!t.resultHash && !row.stagedReceipt,
        '仅可复核一次在点击前中断、未提交且无回执的签收原稿'
      )
    } else if (resume) {
      // A reset can also return a task to pending. Do not treat it as a
      // never-attempted handoff when restoring a disconnected session.
      requireState(
        t.status === 'held' && t.previous === 'pending' && !row.attempted && !t.result,
        '仅能恢复从未登记过投递的待处理暂停单，请核对原任务'
      )
    } else {
      requireState(
        receipt
          ? t.status === 'receipt' && t.receiptDelivery === (verify ? 'review' : undefined)
          : t.status === (verify ? 'review' : 'pending'),
        '当前进度不允许此操作，请勿重复投递'
      )
    }
    const { paused, revision } = this.#db.settings()
    const armed = this.#armed
    const observed =
      data.facts && typeof data.facts === 'object' && !Array.isArray(data.facts)
        ? object(data.facts)
        : {}
    const target = receipt ? t.from : t.to
    const dedicated = observed.target === target && observed.dedicated === true
    if (!resume && dedicated && observed.needsApproval === true)
      return this.#approval(row, target)
    // All facts come from the authorized operator. Missing or ambiguous
    // observations never count as permission to type or click.
    const failures: [unknown, string][] = [
      [listening && !paused && !this.#blocked(id), '工作区暂停或文件异常'],
      [dedicated, '无法确认接收方和专用会话'],
      [observed.needsApproval === undefined || observed.needsApproval === false, '仍需审核或审核状态不明'],
      [observed.background === true && observed.unchanged === true, '前台或最近使用状态不明确'],
      [observed.loggedIn === true, '未能确认客户端登录'],
      [observed.idle === true, '客户端正忙或无法核实空闲'],
      [
        observed.input === (verify || recheck ? 'matches' : 'empty'),
        verify || recheck ? '输入全文与本次指令不一致或无法核对' : '已有草稿或输入状态不明'
      ],
      [
        !verify ||
          (armed?.id === id &&
            armed.revision === revision &&
            this.#now() >= armed.at &&
            this.#now() - armed.at < 120000),
        '核对已失效，请查原会话，禁止重发'
      ]
    ]
    const failed = failures.find(([ok]) => !ok)
    if (resume) {
      requireState(observed.ownerConfirmed === true, '需要本人明确同意继续这张原单')
      requireState(observed.inputHash === t.inputHash, '请核对原单输入摘要')
      if (failed) throw new Conflict(failed[1])
      if (!recheck) return this.#action({ ...data, action: 'resume' })
      requireState(observed.confirmedUnsent === true, '须确认从未点击提交且原会话没有对应消息')
      requireState(observed.resultHash === t.resultHash, '请核对原单结果摘要')
      // Input and result hashes survive a move, but the draft names an absolute path.
      const block = this.#receiptDraftBlock(row)
      requireState(block !== 'already-rechecked', '签收原稿复核机会已用，请保留原单并核对原会话')
      requireState(block !== 'folder-unverified',
        '签收原稿的共享目录已变化或无法核实，请保留原单并核对原会话')
      requireState(!this.#writeInProgress(id), '同号文件正在写入或状态不明，禁止继续')
    }
    if (failed) return this.#hold(row, failed[1])
    if (receipt && this.#writeInProgress(id))
      return this.#hold(row, '同号文件正在写入或状态不明，暂停签收请求')
    if (verify) {
      this.#armed = undefined
      if (receipt) t.receiptDelivery = 'verified'
      this.#record(row, receipt
        ? '已核对发起端与签收指令，尚未确认是否发送'
        : '已核对后台会话和指令全文，尚未确认是否发送')
      return id
    }
    if (receipt) {
      if (recheck) {
        // The original draft is still in place. Only re-arm verification,
        // never issue a second fill or reuse the first click permission.
        row.receiptRechecked = true
        t.previous = null
        t.status = 'receipt'
        t.reason = ''
      } else {
        row.receiptFolder = directoryKey(this.exchange.folder)
      }
      t.receiptDelivery = 'review'
      this.#record(row, recheck
        ? '经本人同意，操作者确认未点击且签收原稿一致，仅恢复提交前复核'
        : '已登记请原发起端复核结果，禁止重复提交')
    } else {
      this.#action({ ...data, action: 'prepare' })
      if (this.#db.get(id)?.task.status !== 'review') return
    }
    this.#armed = {
      id,
      version: data.version + 1,
      revision: this.#db.settings().revision,
      at: this.#now()
    }
  }
  #action(data: Record<string, unknown>) {
    const id = taskId(data.id),
      row = this.#db.get(id)
    requireState(row && row.task.id === id, '没有找到该任务')
    const t = row.task,
      action = data.action
    requireState(t.version === data.version, '任务已更新，请先核对最新状态', 'stale-version')
    const blocked = this.#blocked(id)
    const progress = action === 'receive' || action === 'claim' || action === 'begin'
    const extension = progress || action === 'request-supplement'
    if (!['hold', 'approval', 'cancel'].includes(String(action)))
      requireState(!blocked, '存在文件或记录异常，请先核对原件并重新扫描', 'files-unresolved')
    if (extension || ['prepare', 'sent', 'receipt-sent', 'resume', 'resume-unstarted'].includes(String(action)))
      requireState(!this.#db.settings().paused, '工作区已暂停，请先恢复工作区', 'paused')
    // A normal in-flight write may follow an actual send. Keep sent and
    // receipt-sent available for recording what has already happened.
    if (extension || ['resume', 'resume-unstarted', 'reset', 'complete', 'accept', 'reject'].includes(String(action)))
      requireState(!this.#writeInProgress(id), '同号文件正在写入或状态不明，请先核对原件', 'write-in-progress')
    if (progress) {
      requireState(t.status === 'sent' && data.actor === t.to, '仅可为已发任务的接收方登记进度')
      const facts = t.activity ??= {}
      const expected = !facts.receive ? 'receive' : !facts.claim ? 'claim' : !facts.begin ? 'begin' : null
      requireState(action === expected, '请按收件、认领、开始处理的顺序登记，不要重复确认',
        facts[action] ? 'already-recorded' : undefined)
      const evidence = content(data.text, '进度依据', 500)
      const at = this.#now()
      facts[action] = { actor: t.to, at, evidence }
      const message = { receive: '已确认收件', claim: '已认领任务', begin: '已开始处理' }[action]
      return this.#record(row, message + ' · ' + evidence, at, { action })
    }
    switch (action) {
      case 'request-supplement': {
        requireState(t.status === 'receipt' && t.resultHash && !row.stagedReceipt,
          '须有待签收的结果且没有暂存决定')
        requireState(!t.receiptDelivery,
          '签收请求已经登记，即使尚未发送也不能退补。请核对原会话和回执，不要重复请求')
        requireState(t.context && t.context.round < t.context.maxRounds, '没有关联或剩余轮次，不能退补')
        t.reason = content(data.text, '补件要求', decisionReasonLimit)
        t.status = 'returned'
        return this.#record(row, '已退补 · ' + t.reason, this.#now(), { action })
      }
      case 'hold':
        return this.#hold(row, data.text)
      case 'approval':
        return this.#approval(row, data.text)
      // A delivered but explicitly unstarted operation is distinct from an
      // unsent message. Keep the original sent record and require fresh gates.
      case 'resume-unstarted': {
        requireState(
          t.status === 'held' && t.previous === 'sent' && !t.result && !t.resumedUnstarted &&
            !t.activity?.receive && !hasReadActivity(t),
          '仅允许对方已明确未开始、已发送且暂停的原任务继续一次'
        )
        const evidence = content(data.text, '已核实未开始及本次授权依据', 500)
        t.previous = null
        t.status = 'pending'
        t.resumedUnstarted = true
        t.reason = ''
        return this.#record(row, '原消息已发送，对方确认未执行，按授权同号继续一次 · ' + evidence)
      }
      case 'resume': {
        requireState(t.status === 'held' && t.previous, '此任务没有暂停')
        t.status = t.previous
        t.previous = null
        t.reason = ''
        return this.#record(row, '已解除暂停，未自动发送')
      }
      case 'prepare': {
        requireState(t.status === 'pending', '已有投递记录，请先核对，禁止重复发送')
        requireState(canPrepare(t), '请先补齐输入材料并核对清单，再登记投递')
        if (this.#writeInProgress(id))
          return this.#hold(row, '同号文件正在写入或状态不明，禁止投递')
        t.status = 'review'
        t.reason = '已登记投递，尚未确认是否送达。请先核对目标会话和已有结果。'
        row.attempted = true
        return this.#record(row, '已登记本次投递意图，程序不会代发')
      }
      case 'receipt-sent': {
        requireState(
          t.status === 'receipt' && t.receiptDelivery === 'verified',
          '请先核对原会话和签收状态'
        )
        t.receiptDelivery = 'sent'
        return this.#record(row, '已向原发起方提交复核请求，等待签收文件')
      }
      case 'sent': {
        requireState(t.status === 'review', '请先登记投递')
        t.status = 'sent'
        t.reason = ''
        return this.#record(row, '操作者确认已发送，等待结果')
      }
      case 'reset': {
        requireState(['review', 'sent'].includes(t.status) && !t.activity?.receive && !hasReadActivity(t),
          '当前状态不能重新排队')
        const note = content(data.text, '未发送的核实依据', 500)
        t.status = 'pending'
        t.reason = ''
        return this.#record(row, '操作者确认未发，退回待办 · ' + note)
      }
      case 'complete':
        requireState(t.status === 'sent' || t.status === 'review', '请先核对投递记录')
        return this.#finish(row, data.text, false)
      case 'accept':
      case 'reject':
        return this.#decision(row, action, data.text, false)
      case 'cancel':
        requireState(phase(t) === 'pending', '只能撤回尚未投递的任务')
        t.status = 'cancelled'
        t.previous = null
        t.reason = '操作者撤回'
        return this.#record(row, t.reason)
      default:
        throw new Invalid('未识别的任务操作')
    }
  }

  // Database entries remain authoritative across restarts. Published input
  // cannot be silently regenerated after deletion or replaced by edited text.
  #sync(row: Entry, names: Set<string>, mayPublish: boolean) {
    const t = row.task,
      id = t.id
    const input = id + '.input.json',
      result = id + '.result.json',
      receipt = id + '.receipt.json'
    if (!t.result && active.has(t.status) && this.#now() >= t.expiresAt) {
      const uncertain = ['sent', 'review'].includes(phase(t))
      t.status = 'expired'
      t.previous = null
      t.reason = uncertain
        ? '已逾期，可能已经发送。请核对原件，不要重发。'
        : '已过期，请保留原编号并核对。'
      this.#record(row, t.reason)
    }
    let field = input
    try {
      if (t.context) this.#checkParent(t.context, t.from)
      const retired = t.status === 'expired' || t.status === 'cancelled'
      if (retired && row.relayId && !row.retired) {
        this.#db.relay.cancel(row.relayId, t.from)
        row.retired = true
        this.#db.save(row, false)
      }
      if (!row.inputPublished) {
        // Publication may have succeeded just before a crash. In that case
        // publish compares the existing input before accepting offline replies.
        requireState(names.has(input) || !this.exchange.hasReplyFiles(id),
          '首次发布输入前已有同号回件或在途写入，请先核对原件和工作区备份')
        this.exchange.publish(input, inputText(t))
        row.inputPublished = true
        this.#db.save(row, false)
      }
      requireState(this.exchange.read(input) === inputText(t), '输入快照被改动，请按保存的原件恢复')
      if (this.#blocked(id)) return
      if (t.materials) {
        reconcileFiles(row, this.#db, this.exchange, name => { field = name },
          mayPublish && !retired && t.status !== 'held')
        field = input
      }
      if (!row.relayId && !retired) {
        row.relayId = this.#db.relay.ensure(id, t.from, t.inputHash)
        this.#db.save(row, false)
      }
      if (!retired && row.relayId && row.attempted && !row.acknowledged) {
        this.#db.relay.acknowledge(row.relayId, t.to)
        row.acknowledged = true
        this.#db.save(row, false)
      }
      field = result
      if (t.result !== null && !row.resultPublished) {
        this.exchange.publish(result, json({ inputHash: t.inputHash, materialHash: t.materials?.materialHash, result: t.result }))
        row.resultPublished = true
        this.#db.save(row, false)
      }
      if (row.resultPublished || names.has(result)) {
        const data = parse(this.exchange.read(result), t.materials
          ? ['inputHash', 'materialHash', 'result'] : ['inputHash', 'result'])
        requireState(data.inputHash === t.inputHash, '输入版本不符，结果未合并')
        if (t.materials) requireState(t.materials.materialHash && t.materials.materialHash === data.materialHash,
          '材料未就绪或版本不符，请先移出提前交付并重新核对')
        if (t.result === null) this.#finish(row, data.result, true)
        else requireState(data.result === t.result, '结果与已保存版本不一致，原件保持不变')
      }
      if (row.relayId && t.resultHash && !row.replied) {
        this.#db.relay.reply(row.relayId, t.to, t.resultHash)
        row.replied = true
        this.#db.save(row, false)
      }
      field = receipt
      // A decision seen before the result cannot attest to a read-back.
      // Remember it across restarts until the file is explicitly withdrawn.
      if (row.earlyReceipt && !names.has(receipt)) {
        delete row.earlyReceipt
        this.#record(row, '提前到达的签收文件已移出，等待重新核对')
      }
      if (names.has(receipt) && (!t.resultHash || row.earlyReceipt)) {
        throw new Conflict('提前到达的签收无效，请移出原件，重新核对后再签收')
      }
      const final = t.status === 'accepted' || t.status === 'rejected'
      const decision = t.status === 'accepted' ? 'accept' : 'reject'
      if (final && !row.receiptPublished) {
        this.exchange.publish(receipt, json({ resultHash: t.resultHash, decision, reason: t.reason }))
        row.receiptPublished = true
        this.#db.save(row, false)
      }
      if (row.receiptPublished || row.stagedReceipt || names.has(receipt)) {
        requireState(t.status !== 'returned', '本轮已退补，迟到的签收不能覆盖原记录，请核对并移出冲突文件')
        const data = parse(this.exchange.read(receipt), ['resultHash', 'decision', 'reason'])
        requireState(t.resultHash && data.resultHash === t.resultHash, '结果版本不符，签收决定未合并')
        if (row.stagedReceipt) {
          requireState(
            row.stagedReceipt.decision === data.decision && row.stagedReceipt.reason === data.reason,
            '暂停期间的签收原件已改变，请先恢复原件'
          )
        }
        if (t.status === 'held' && t.previous === 'receipt') {
          // A decision delivered during a hold must not release it or make resume impossible.
          if (data.decision !== 'accept' && data.decision !== 'reject') throw new Invalid('签收决定无效')
          if (!row.stagedReceipt) {
            row.stagedReceipt = {
              decision: data.decision,
              reason: content(data.reason, '决定理由', decisionReasonLimit)
            }
            this.#record(
              row,
              '已暂存' +
                (data.decision === 'accept' ? '签收' : '拒收') +
                '决定，继续后生效 · ' +
                row.stagedReceipt.reason
            )
          }
          return
        }
        if (!final) this.#decision(row, data.decision, data.reason, true)
        else
          requireState(
            data.decision === decision && data.reason === t.reason,
            '签收记录冲突，请核对原件'
          )
      }
    } catch (e) {
      this.#issues.set(field, reason(e))
    } finally {
      // An invalid input/result can also prevent reaching the receipt branch.
      // Never let repairing that different file approve an earlier decision.
      if (!t.resultHash && names.has(receipt) && !row.earlyReceipt) {
        row.earlyReceipt = true
        this.#record(row, '签收先于有效结果到达，已阻止自动合并')
      }
    }
  }

  scan(stopPublication?: string | true) {
    this.#issues.clear()
    let files: Set<string>
    try {
      files = new Set([...this.exchange.list(), ...this.exchange.listAssets()])
    } catch (e) {
      this.#issues.set('工作区', reason(e))
      this.#stopUnsafeDelivery()
      return
    }
    for (const file of files) {
      if (!file.endsWith('.task.json')) continue
      try {
        requireState(!this.#attempt, '专用工作区须用 assist 创建关联单，请先核对原单并移出未导入的任务文件')
        const id = taskId(file.slice(0, -'.task.json'.length))
        const data = parse(this.exchange.read(file), ['from', 'title', 'body'])
        this.#add(id, data, '从共享目录收到任务')
      } catch (e) {
        this.#issues.set(file, reason(e))
      }
    }
    // Validate ancestors first. An issue on an earlier file must also block
    // a descendant's delivery and receipt, even after a move or restart.
    const rows = this.#db.load().sort((a, b) => (a.task.context?.round ?? 1) - (b.task.context?.round ?? 1))
    const known = new Set(rows.map((r) => r.task.id))
    const published = new Set(rows.flatMap(({ task }) => publishedNames(task)))
    for (const file of files) {
      if ((file.endsWith('.bin') || /\.(actual|inputs)\.json$/.test(file)) && !published.has(file))
        this.#issues.set(file, '清单或材料未获本单发布，请保留原件并移出')
      if (!this.#issues.has(file) && !known.has(file.split('.')[0]))
        this.#issues.set(file, '未找到对应任务，请核实文件名和原编号')
    }
    const publish = !this.#db.settings().paused && stopPublication !== true
    for (const row of rows) {
      this.#sync(row, files, publish && row.task.id !== stopPublication)
      if (row.task.context) {
        const prefix = row.task.id.toLowerCase() + '.'
        const problem = [...this.#issues.keys()].find(file => file.toLowerCase().startsWith(prefix))
        trackFiles(this.#db, row, problem, this.#now())
      }
    }
    this.#stopUnsafeDelivery()
  }

  diagnostics() {
    return this.#db.load().flatMap(({ task, diagnostics }) => diagnostics ? [{ id: task.id, log: diagnostics }] : [])
  }
  checkQaMaterials(data: Record<string, unknown>) {
    const id = taskId(data.id), row = this.#db.get(id)
    const { paused, revision } = this.#db.settings()
    requireState(!paused && revision === data.revision && row?.task.id === id &&
      row.task.version === data.version && !this.#blocked(id) && !this.#writeInProgress(id),
      '原单已变化或有文件异常，请重新核对')
    if (data.mode === 'existing') return inspectReadPair(row, this.#db, this.exchange)
    if (data.mode === 'return') return inspectReturn(row, data, this.#db, this.exchange)
    const { binding, verified } = inspectQaSupply(row, data.batch, this.#db, this.exchange)
    return { reportKey: binding.reportKey, projectionKey: binding.projectionKey, verified }
  }
  board(listening: boolean): Board {
    const { paused, revision } = this.#db.settings()
    const problems = Array.from(this.#issues, ([file, reason]) => ({ file, reason }))
    const tasks = this.#db
      .load()
      .map(row => {
        const { task, stagedReceipt, publishing } = row
        // A restored workspace must never point an operator at the old copy.
        const prefix = join(this.exchange.folder, taskId(task.id))
        task.inputFile = prefix + '.input.json'
        task.resultFile = prefix + '.result.json'
        if (task.status === 'held' && stagedReceipt) task.heldDecision = stagedReceipt
        if (task.status === 'held' && task.receiptDelivery === 'verified' && !stagedReceipt) {
          const block = this.#receiptDraftBlock(row)
          if (block) task.receiptDraftBlocked = block
        }
        if (!this.#issues.has('工作区') && this.#writeInProgress(task.id)) task.pendingWrite = true
        if (task.status === 'review' && !paused && listening && !this.#blocked(task.id) && !task.pendingWrite)
          task.prompt = task.materials ? instructions(task) : assignment(task)
        publicMaterials(task, publishing)
        return task
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
    return { tasks, problems, paused: !!paused, revision, folder: this.exchange.folder, listening }
  }
  command(value: unknown, listening: boolean) {
    const data = object(value)
    try {
      this.#apply(data, listening)
    } catch (e) {
      if (e instanceof Conflict || e instanceof Invalid)
        recordRejected(this.#db, data, this.#now(), e)
      throw e
    }
  }
  #apply(data: Record<string, unknown>, listening: boolean) {
    // Don't retry a previously interrupted publication just before pausing it.
    const stopping = data.op === 'action' && ['hold', 'approval', 'cancel'].includes(String(data.action))
    this.scan(data.op === 'pause' && data.paused ? true : stopping ? taskId(data.id) : undefined)
    const qa = data.op === 'qa'
    const { roles, newReview } = data
    if (qa) {
      // A file arrival or another operator can change the ledger between
      // the read-only proposal and this request. Check after reconciliation
      // in the same synchronous writer as pack/supply, before saving anything.
      requireState(this.#db.settings().revision === data.revision,
        '草稿对应的工作区进度已变化，请重新查单')
      data = object(data.payload)
      requireState(data.op === 'pack' || data.op === 'supply', '草稿只能建材料单或补交原单缺件')
    }
    if (data.op === 'scan') return
    let verified: string | void = undefined
    if (data.op === 'pause') {
      const flags = this.#db.settings()
      requireState(data.revision === flags.revision, '工作区已更新，请核对后重试')
      if (typeof data.paused !== 'boolean') throw new Invalid('暂停设置错误')
      this.#db.setPause(data.paused)
    } else if (data.op === 'pack') {
      requireState(listening, '请先恢复监听')
      const { op, id, materials, ...fields } = data
      const draft = validateDraft(fields)
      if (qa && draft.context?.kind === 'supplement')
        requireState(newReview === true, '退补须先核对原预期，确需独立复核时请另行明确选择')
      const key = taskId(id)
      const pack = preparePack(key, materials, this.#now())
      const qaSupply = qa ? bindQaPack(pack.sealed, roles) : undefined
      this.#add(key, draft, '通过本机工作台创建任务', draft.context, { ...pack, qaSupply })
    } else if (data.op === 'supply' || data.op === 'material') {
      requireState(listening, '请先恢复监听')
      this.#materials(data, qa)
    } else if (data.op === 'create' || data.op === 'create-linked') {
      // New clients explicitly use create-linked. A pre-upgrade service
      // would accept "create" and silently discard all association fields.
      const { op, id, ...fields } = data
      const draft = validateDraft(fields)
      if (op === 'create-linked' && !draft.context) throw new Invalid('关联建单缺少上下文')
      this.#add(taskId(id), draft, '通过本机工作台创建任务', draft.context)
    } else if (data.op === 'assist') {
      verified = this.#assist(data, listening)
    } else if (data.op === 'action') {
      if (
        data.action === 'resume-unstarted' ||
        data.action === 'receive' || data.action === 'claim' ||
        data.action === 'begin' || data.action === 'request-supplement' ||
        data.action === 'prepare' ||
        data.action === 'resume' ||
        data.action === 'sent' ||
        data.action === 'receipt-sent'
      )
        requireState(listening, '文件监听中断，请先恢复监听')
      this.#action(data)
    } else throw new Invalid('未识别的操作')
    this.scan()
    // A writer can start during the final scan after verify consumed the gate.
    // Check only before returning permission. Later writes may follow a real click.
    if (verified) this.#stopUnsafeDelivery(verified)
  }
}
