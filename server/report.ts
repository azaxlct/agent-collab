import type { Board, Diagnostics, Progress, Role, Task } from '../shared/model.ts'
import { attention } from '../shared/attention.ts'
import { incident } from './diagnostics.ts'
import { referenceId } from './context.ts'
import { taskId } from './protocol.ts'

export type QueryOptions = {
  trace?: boolean
  externalId?: string
  projectId?: string
  attemptId?: string
  notes?: boolean
  format?: 'json' | 'markdown'
}

// Earlier journals stored a label and an optional private note together.
// Never echo unrecognized log text or infer a human actor from a transport event.
const labels = new Map([
  ['通过本机工作台创建任务', 'create'], ['从共享目录收到任务', 'import'],
  ['已登记本次投递意图，程序不会代发', 'prepare'],
  ['已核对后台会话和指令全文，尚未确认是否发送', 'verify'],
  ['操作者确认已发送，等待结果', 'sent'], ['操作者确认未发，退回待办', 'reset'],
  ['已暂停', 'hold'], ['已解除暂停，未自动发送', 'resume'],
  ['原消息已发送，对方确认未执行，按授权同号继续一次', 'resume-unstarted'],
  ['已从共享目录收取结果，等待签收', 'result-file'], ['已人工登记结果，等待签收', 'complete'],
  ['已登记请原发起端复核结果，禁止重复提交', 'receipt-gate'],
  ['已核对发起端与签收指令，尚未确认是否发送', 'receipt-verify'],
  ['已向原发起方提交复核请求，等待签收文件', 'receipt-sent'],
  ['经本人同意，操作者确认未点击且签收原稿一致，仅恢复提交前复核', 'resume-receipt'],
  ['已暂存签收决定，继续后生效', 'staged-accept'], ['已暂存拒收决定，继续后生效', 'staged-reject'],
  ['签收先于有效结果到达，已阻止自动合并', 'early-receipt'],
  ['提前到达的签收文件已移出，等待重新核对', 'early-receipt-removed'],
  ['共享目录签收', 'accept-file'], ['共享目录拒收', 'reject-file'],
  ['管理页签收', 'accept'], ['管理页拒收', 'reject'], ['操作者撤回', 'cancel'],
  ['已逾期，可能已经发送。请核对原件，不要重发。', 'expired'],
  ['已过期，请保留原编号并核对。', 'expired']
])

function history(task: Task, notes: boolean) {
  return task.history.map(({ at, message, action, source, actor, key, keys, phase }, i) => {
    const [label, ...rest] = message.split(' · ')
    const approval = /^(Codex|Dot|Muse) 需要本人审核$/.exec(label)
    const progress = (action === 'receive' || action === 'claim' || action === 'begin') && task.activity?.[action]
    return {
      version: task.version === task.history.length ? i + 1 : null,
      at, action: action ?? (approval ? 'approval' : labels.get(label) ?? 'unknown'),
      ...(progress ? { actor: progress.actor } : actor && { actor }),
      ...(key && { key }),
      ...(keys && { keys }),
      ...(phase && { phase }),
      ...(source || approval ? { source: source ?? approval?.[1].toLowerCase() } : {}),
      ...(notes && rest.length && { note: rest.join(' · ') })
    }
  })
}

function materialDetails(m: NonNullable<Task['materials']>, notes: boolean) {
  const { independent, expected, released, inputManifestHash, actualManifestHash, materialHash } = m
  return {
    independent, inputManifestHash, actualManifestHash, materialHash,
    files: m.files.map(({ key, phase, version, source, state, at, size, sha256, read, reason }) => ({
      key, phase, version, source, state, at, size, ...(read && { sha256, read }),
      ...(notes && reason && { reason })
    })),
    ...(expected && { expected: { actor: expected.actor, at: expected.at, hash: expected.hash,
      ...(notes && { expectation: expected.expectation, basis: expected.basis }) } }),
    ...(released && { released: { at: released.at, ...(notes && { reason: released.reason }) } })
  }
}

function details(t: Task, notes: boolean) {
  const activity: Partial<Record<Progress, { actor: Role; at: number; evidence?: string }>> = {}
  for (const stage of ['receive', 'claim', 'begin'] as const) {
    const event = t.activity?.[stage]
    if (event) activity[stage] = {
      actor: event.actor, at: event.at, ...(notes && { evidence: event.evidence })
    }
  }
  const { id, version, from, to, status, previous, context, createdAt, updatedAt, expiresAt,
    inputHash, resultHash, receiptDelivery, resumedUnstarted, holdInfo, heldDecision } = t
  return {
    id, version, from, to, status, previous, context, createdAt, updatedAt, expiresAt,
    inputHash, resultHash, receiptDelivery, resumedUnstarted, activity, holdInfo,
    ...(t.receiptDraftBlocked && { receiptDraftBlocked: t.receiptDraftBlocked }),
    ...(t.materials && { packageId: t.packageId, materials: materialDetails(t.materials, notes) }),
    ...((t.materials || t.pendingWrite) && { pendingWrite: !!t.pendingWrite }),
    decision: status === 'accepted' ? 'accept' : status === 'rejected' ? 'reject' : null,
    ...(heldDecision && { heldDecision: {
      decision: heldDecision.decision, ...(notes && { reason: heldDecision.reason })
    } }),
    ...(notes && t.reason && { reason: t.reason })
  }
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0
}

function elapsed(start: number | undefined, end: number) {
  return start !== undefined && Number.isFinite(start) && start <= end ? end - start : null
}

function tracedRound(task: Task, log: Diagnostics | undefined, now: number, notes: boolean, child?: Task) {
  const events = history(task, notes)
  const holds = events.flatMap((event, i) => {
    if (event.action !== 'hold') return []
    const after = events.slice(i + 1)
    const end = after.find(e =>
      ['resume', 'resume-unstarted', 'resume-receipt', 'cancel', 'expired', 'hold'].includes(e.action))
    const approval = event.source ? event :
      after.slice(0, end ? after.indexOf(end) : undefined).find(e => e.action === 'approval')
    const ongoing = !end && task.status === 'held'
    const known = end && end.action !== 'hold' ? end : undefined
    return [{
      at: event.at, phase: event.phase ?? null, source: approval?.source ?? null, approvalAt: approval?.at ?? null,
      ...(event.note && { reason: event.note }),
      until: known?.at ?? null, durationMs: ongoing || known ? elapsed(event.at, known?.at ?? now) : null,
      outcome: known?.action ?? (ongoing ? 'held' : 'unknown')
    }]
  })
  const diagnostics = (log?.events ?? []).map(e => ({
    ...e, ...(e.operation === 'files' && {
      outcome: e.supersededAt !== undefined ? 'superseded' : e.recoveredAt !== undefined ? 'verified' : 'unresolved',
      durationMs: e.supersededAt !== undefined ? null : elapsed(e.at, e.recoveredAt ?? now)
    })
  }))
  // Establish only the wait until the next round was created. Its files,
  // delivery and acceptance are separate facts on that child.
  const requested = events.find(e => e.action === 'request-supplement')
  const supplement = requested && {
    at: requested.at, until: child?.createdAt ?? null,
    durationMs: elapsed(requested.at, child?.createdAt ?? now),
    outcome: child ? 'round-created' : 'waiting'
  }
  return { history: events, holds, ...(supplement && { supplement }), diagnostics,
    diagnosticsTruncated: !!log?.truncated }
}

function currentStep(board: Board, t: Task, log: Diagnostics | undefined, now: number,
  hold?: ReturnType<typeof tracedRound>['holds'][number]) {
  const guidance = attention(board, t, now)
  const m = t.materials
  const problem = incident(log)
  const unavailable = !board.listening || board.problems.some(p => p.file === '工作区')
  const terminal = ['accepted', 'rejected', 'cancelled', 'expired'].includes(t.status)
  // Time since the last workflow change is not time spent blocked. A partial
  // file or a stopped listener has no durable start time in the task journal.
  let blocker: string | null = null
  let since: number | undefined
  if (unavailable) blocker = 'workspace-unavailable'
  else if (problem) { blocker = problem.code; since = problem.at }
  else if (t.pendingWrite) blocker = 'write-in-progress'
  else if (t.status === 'held') {
    blocker = t.holdInfo?.approval ? 'approval' : 'held'
    since = t.holdInfo?.approval ? hold?.approvalAt ?? undefined : t.holdInfo?.since
  } else if (t.status === 'expired') {
    blocker = 'expired'
    since = t.history.find(e => e.phase === 'expired')?.at
  } else if (!terminal && board.paused) blocker = 'workspace-paused'
  else if (t.status === 'returned') {
    blocker = 'supplement-requested'
    since = t.history.find(e => e.action === 'request-supplement')?.at
  } else if (!terminal && guidance.missing.length) {
    const unreadable = m?.files.filter(f => f.state === 'unreadable')
    if (unreadable?.length) {
      blocker = 'unreadable'
      const starts = unreadable.map(f => t.history.findLast(e => e.action === 'unreadable' && e.key === f.key)?.at)
      if (starts.every(a => a !== undefined)) since = Math.min(...starts)
    } else {
      blocker = 'missing-files'
      const starts = m?.files.filter(f => guidance.missing.includes(f.key))
        .map(f => f.phase === 'actual' ? m.released?.at : f.at)
      if (starts?.length && starts.every(a => a !== undefined)) since = Math.min(...starts)
    }
  } else if (!terminal && m?.expected && !m.released) {
    blocker = 'release-approval'
    since = m.expected.at
  }
  return {
    id: t.id, round: t.context!.round, status: t.status, phase: t.previous ?? t.status,
    owner: terminal && !blocker ? null : guidance.owner, last: guidance.last, missing: guidance.missing,
    waitingMs: terminal && !blocker ? null : elapsed(blocker ? since : guidance.since, now),
    blocker, blockedSince: since ?? null, blockedMs: elapsed(since, now),
    next: guidance.next, avoid: guidance.avoid
  }
}

export function report(board: Board, verb: string, key: string, options: QueryOptions):
  ReturnType<typeof snapshot> | { markdown: string } {
  const data = snapshot(board, verb, key, options)
  if (verb === 'export' && options.format === 'markdown' && 'history' in data)
    return { markdown: markdown(data) }
  return data
}

function snapshot(board: Board, verb: string, key: string, options: QueryOptions) {
  const { revision, paused, listening, problems, tasks } = board
  const state = { revision, paused, listening, issues: problems.length }
  const next = new Map<string, string>()
  for (const task of tasks) if (task.context?.parentId) next.set(task.context.parentId, task.id)
  const item = (task: Task, notes: boolean) => ({
    ...details(task, notes), nextId: next.get(task.id) ?? null,
    affected: !listening || problems.some(p => p.file === '工作区' ||
      p.file.toLowerCase().startsWith(task.id.toLowerCase() + '.'))
  })
  if (verb === 'inbox') {
    const now = Date.now()
    const pending = tasks.flatMap(t => {
      const step = attention(board, t, now)
      return step.needed ? [{ ...item(t, false), approval: t.holdInfo?.approval,
        attention: step, waitingMs: Math.max(0, now - step.since) }] : []
    }).sort((a, b) => a.attention.since - b.attention.since)
    return { ...state, at: now, tasks: pending }
  }
  if (verb === 'find') {
    const external = referenceId(options.externalId)
    const project = options.projectId === undefined ? undefined : referenceId(options.projectId)
    const attempt = options.attemptId === undefined ? undefined : referenceId(options.attemptId)
    const rounds = tasks.filter(({ context: c }) => c && c.externalId === external &&
      (!project || project === c.projectId) && (!attempt || attempt === c.attemptId))
      .sort(({ context: a }, { context: b }) => compare(a!.projectId, b!.projectId) ||
        compare(a!.attemptId, b!.attemptId) || a!.round - b!.round)
    if (!options.trace) {
      if (options.notes) throw new Error('查询附加备注须指定 --trace 及项目、原单和尝试号')
      return { ...state, matches: rounds.map(t => item(t, false)) }
    }
    if (!project || !attempt) throw new Error('--trace 需要 --project-id、--external-id 和 --attempt-id')
    if (!board.diagnostics) throw new Error('服务不支持追溯，请先核对工作台版本')
    const now = Date.now()
    const logs = new Map(board.diagnostics.map(d => [d.id, d.log]))
    const notes = options.notes === true
    const matches = rounds.map((t, index) => {
      const child = rounds[index + 1]
      return { ...item(t, notes), ...tracedRound(t, logs.get(t.id), now, notes,
        child?.context?.parentId === t.id ? child : undefined) }
    })
    const current = rounds.at(-1)
    return { ...state, at: now, matches,
      current: current ? currentStep(board, current, logs.get(current.id), now, matches.at(-1)?.holds.at(-1)) : null }
  }
  const id = taskId(key)
  const task = tasks.find(t => t.id === id)
  if (!task) throw new Error('找不到任务')
  const notes = options.notes === true
  const data = { ...state, ...item(task, notes) }
  return verb === 'show' ? data : { ...data, history: history(task, notes) }
}

// All dynamic lines are indented literal blocks. Quote notes to keep embedded
// line breaks, Markdown fences, terminal controls and links inert.
function markdown(t: Extract<ReturnType<typeof snapshot>, { history: unknown }>) {
  const when = (at: number) => new Date(at).toISOString()
  const lines = [
    '# 交接记录草稿', '',
    '仅记录本机交接。未登记的步骤保持未知，角色信息不能证明身份。', '',
    '    单据  ' + t.id + '  v' + t.version + '  ' + t.from + ' → ' + t.to,
    '    状态  ' + t.status + (t.previous ? '  暂停前阶段 ' + t.previous : ''),
    '    决定  ' + (t.decision ?? '无') + (t.heldDecision ? '  暂存 ' + t.heldDecision.decision : ''),
    '    创建  ' + when(t.createdAt) + '  更新 ' + when(t.updatedAt),
    '    工作区  修订 ' + t.revision + '  暂停 ' + t.paused + '  监听 ' + t.listening +
      '  异常 ' + t.issues + '  影响本单 ' + t.affected,
    '    输入 SHA-256  ' + t.inputHash,
    '    结果 SHA-256  ' + (t.resultHash ?? '无')
  ]
  if (t.holdInfo) lines.push('    暂停时间  ' + when(t.holdInfo.since) + '  审核来源 ' + (t.holdInfo.approval ?? '无'))
  if (t.receiptDelivery) lines.push('    签收请求  ' + t.receiptDelivery)
  if (t.reason) lines.push('    原因  ' + JSON.stringify(t.reason))
  if (t.heldDecision?.reason) lines.push('    暂存理由  ' + JSON.stringify(t.heldDecision.reason))
  const c = t.context
  if (c) {
    lines.push('', '## 关联', '',
      '    项目 ' + c.projectId + '  外部编号 ' + c.externalId + '  尝试 ' + c.attemptId,
      '    轮次 ' + c.round + '/' + c.maxRounds + '  材料版本 ' + c.materialVersion,
      '    上一单 ' + (c.parentId ?? '无') + '  下一单 ' + (t.nextId ?? '无'))
    if (c.kind) lines.push('    类型 ' + c.kind + '  上轮结果 SHA-256 ' + c.parentResultHash)
    if (c.parentExpectedHash) lines.push('    补正引用上轮锁定预期 SHA-256 ' + c.parentExpectedHash)
  }
  const m = t.materials
  if (m) {
    lines.push('', '## 材料记录', '',
      '    输入清单  ' + (m.inputManifestHash ?? '待补齐'),
      '    交付摘要  ' + (m.materialHash ?? '未就绪'))
    if (m.independent) lines.push('    独立预期  ' + (m.expected?.hash ?? '未锁定'),
      '    实际材料  ' + (m.released ? when(m.released.at) + '  ' + (m.actualManifestHash ?? '待补齐') : '未开放'))
    if (m.expected?.expectation) lines.push('    预期  ' + JSON.stringify(m.expected.expectation),
      '    依据  ' + JSON.stringify(m.expected.basis))
    if (m.released?.reason) lines.push('    开放依据  ' + JSON.stringify(m.released.reason))
    for (const f of m.files) lines.push('    ' + when(f.at) + '  ' + f.phase + '  ' + f.key + '  ' +
      f.version + '  ' + f.source + '  ' + f.state + (f.size === undefined ? '' : '  ' + f.size + ' B') +
      (f.read ? '  ' + f.read.actor + '  ' + when(f.read.at) + '  ' + f.sha256 : '') +
      (f.reason ? '  ' + JSON.stringify(f.reason) : ''))
  }
  lines.push('', '## 操作记录', '')
  for (const event of t.history) {
    lines.push('    ' + when(event.at) + '  v' + (event.version ?? '?') + '  ' + event.action +
      (event.actor ? '  ' + event.actor : '') + (event.source ? '  ' + event.source : '') +
      (event.key ? '  ' + event.key : '') +
      (event.note ? '  ' + JSON.stringify(event.note) : ''))
  }
  return lines.join('\n')
}
