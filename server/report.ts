import type { Board, Progress, Role, Task } from '../shared/model.ts'
import { referenceId } from './context.ts'
import { taskId } from './protocol.ts'

export type QueryOptions = {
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
  return task.history.map(({ at, message, action, source }, i) => {
    const [label, ...rest] = message.split(' · ')
    const approval = /^(Codex|Dot|Muse) 需要本人审核$/.exec(label)
    const progress = action && action !== 'request-supplement' && task.activity?.[action]
    return {
      version: task.version === task.history.length ? i + 1 : null,
      at, action: action ?? (approval ? 'approval' : labels.get(label) ?? 'unknown'),
      ...(progress && { actor: progress.actor }),
      ...(source || approval ? { source: source ?? approval?.[1].toLowerCase() } : {}),
      ...(notes && rest.length && { note: rest.join(' · ') })
    }
  })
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
  if (verb === 'find') {
    const external = referenceId(options.externalId)
    const project = options.projectId === undefined ? undefined : referenceId(options.projectId)
    const attempt = options.attemptId === undefined ? undefined : referenceId(options.attemptId)
    const matches = tasks.filter(({ context: c }) => c && c.externalId === external &&
      (!project || project === c.projectId) && (!attempt || attempt === c.attemptId))
      .sort(({ context: a }, { context: b }) => compare(a!.projectId, b!.projectId) ||
        compare(a!.attemptId, b!.attemptId) || a!.round - b!.round)
      .map(t => item(t, false))
    return { ...state, matches }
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
  }
  lines.push('', '## 操作记录', '')
  for (const event of t.history) {
    lines.push('    ' + when(event.at) + '  v' + (event.version ?? '?') + '  ' + event.action +
      (event.actor ? '  ' + event.actor : '') + (event.source ? '  ' + event.source : '') +
      (event.note ? '  ' + JSON.stringify(event.note) : ''))
  }
  return lines.join('\n')
}
