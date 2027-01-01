import type { Board, Role, Task } from './model.ts'

// The queue must also reconcile files and check the version before writing.
export function canPrepare(t: Task): boolean {
  const m = t.materials
  return !m || (!!m.inputManifestHash && m.files.every(f =>
    f.phase !== 'input' || f.state === 'delivered' || f.state === 'read'))
}

export function hasReadActivity(t: Task): boolean {
  const m = t.materials
  return !!m && (!!m.expected || m.files.some(f => f.state === 'read' || f.state === 'unreadable'))
}

export function canExpect(t: Task): boolean {
  const m = t.materials
  return !!m?.independent && !m.expected && !m.released && !!m.inputManifestHash &&
    m.files.every(f => f.phase !== 'input' || f.state === 'read')
}

export function canComplete(t: Task): boolean {
  const m = t.materials
  return !m || (!!m.materialHash && !!m.inputManifestHash &&
    (!m.independent || !!(m.expected && m.released && m.actualManifestHash)) &&
    m.files.every(f => f.state === 'read'))
}

export function hasFileProblem(board: Board, id: string): boolean {
  const prefix = id.toLowerCase() + '.'
  return board.problems.some(({ file }) => file === '工作区' || file.toLowerCase().startsWith(prefix))
}

export interface Attention {
  needed: boolean
  owner: Role | 'operator'
  since: number
  last: string
  next: string
  avoid: string
  missing: string[]
}

const events: Record<NonNullable<Task['history'][number]['action']>, string> = {
  receive: '已确认收件', claim: '已认领', begin: '已开始处理',
  'request-supplement': '已退补', read: '已核实附件读取', unreadable: '已登记无法读取',
  supply: '已登记补交材料', 'restore-file': '已登记恢复原件', expect: '已锁定独立预期', release: '已批准开放'
}

// Never promote a reason, history message, filename or draft to public summaries.
function lastConfirmed(t: Task): string {
  if (t.heldDecision) return '已暂存决定，尚未生效'
  // A hold/resume pair records no new delivery. Do not let it obscure the
  // last confirmed file or progress event, nor a result that arrived on hold.
  const phase = t.previous ?? t.status
  // Supplying a missing input while pending predates the confirmed send.
  // Older progress records have no phase but could only follow a send.
  const action = phase === 'sent'
    ? t.history.findLast(e => e.action && (!e.phase || e.phase === 'sent'))?.action
    : phase === 'pending' ? t.history.at(-1)?.action : undefined
  if (action && events[action]) return events[action]
  switch (phase) {
    case 'pending': return t.resumedUnstarted ? '已获准同号继续一次' : '已保留待处理任务'
    case 'review': return '已登记投递，尚未确认发送'
    case 'sent':
      if (t.materials?.released) return '已批准开放'
      if (t.materials?.expected) return '已锁定独立预期'
      if (t.activity?.begin) return events.begin
      if (t.activity?.claim) return events.claim
      if (t.activity?.receive) return events.receive
      return '已确认发送'
    case 'receipt':
      if (t.receiptDelivery === 'sent') return '已提交签收请求'
      if (t.receiptDelivery === 'verified') return '已核对签收请求，发送未确认'
      return t.receiptDelivery ? '已登记签收请求' : '已收取结果'
    case 'returned': return '已退补'
    case 'rejected': return '已拒收'
    case 'accepted': return '已签收'
    case 'cancelled': return '已撤回'
    case 'expired': return '已过期，记录保留'
    case 'held': return '已暂停'
  }
}

// One hour only changes the inbox filter, never the Bark timer or permission to act.
export function attention(board: Board, t: Task, now: number): Attention {
  const m = t.materials
  const missing = (m?.files ?? []).filter(f =>
    f.state === 'missing' || f.state === 'collected' || f.state === 'unreadable').map(f => f.key)
  const since = t.holdInfo?.since ?? t.updatedAt
  const overdue = now - since >= 3_600_000
  const last = lastConfirmed(t)
  function step(next: string, avoid: string, owner: Attention['owner'] = 'operator', needed = true): Attention {
    return { needed, owner, since, last, next, avoid, missing }
  }
  const retired = ['accepted', 'rejected', 'cancelled'].includes(t.status)
  const linked = t.status === 'returned' && board.tasks.some(child => child.context?.parentId === t.id)
  const ownIssue = board.problems.some(p => p.file.toLowerCase().startsWith(t.id.toLowerCase() + '.'))
  if (ownIssue) return step('保留冲突文件，核对原件后重新扫描。', '不要覆盖原件、重发或签收。')
  if (t.pendingWrite) return step('同号文件正在写入，先核对在途结果或回执。', '不要覆盖临时件、重发或重复签收。')
  if (linked || retired)
    return step(linked ? '下一轮已创建，可直接查看进度。' : '本轮已结束。', '不要重复派发。', 'operator', false)
  if (t.status === 'expired') return step('核对原会话与迟到文件，保留未完成项。', '不要重发或自动续单。')
  if (!board.listening || hasFileProblem(board, t.id))
    return step('先恢复工作区并核对原件。', '核对前不要继续、重发或签收。')
  if (board.paused) return step('请先核对全局暂停原因，再决定是否恢复投递。', '不要重发或自行解除单条暂停。')
  if (t.status === 'held') {
    if (t.heldDecision) return step('本人核对原件后继续，暂存决定将生效。', '不要再次签收。')
    if (t.holdInfo?.approval)
      return step('回原会话完成人工审核，再核对原单并确认继续。', '不要重复投递或代替本人审批。')
    if (t.receiptDraftBlocked)
      return step(t.receiptDraftBlocked === 'already-rechecked'
        ? '签收原稿复核机会已用，请本人核对原会话和回执。'
        : '无法确认原稿的共享目录，请本人核对原会话和原件。', '保留暂停，不要重填或再次提交。')
    if (t.receiptDelivery === 'verified')
      return step('核对原会话和签收原稿，确认未点击且本人同意后按原稿恢复流程处理。', '不要重填或重复提交。')
    return step('核实阻塞已解除并获准后，按原单继续。', '不要清除草稿、重新建单或重发。')
  }
  if (t.status === 'returned')
    return step('核对退补要求，材料备齐后按原方向另建补件单。', '不要覆盖或再次签收原单。')
  if (t.status === 'review')
    return step('先查原会话。确认尚未发出且会话空闲时，才可交给接收方。', '发送情况不明时不要重发。')
  if (t.status === 'receipt') {
    if (t.receiptDelivery === 'sent')
      return step('核对原会话和回执，等待发起方决定。', '不要重复请求签收。', t.from, overdue)
    if (t.receiptDelivery) return step('核对已登记的签收请求和原会话。', '不要重复提交签收请求。')
    return step('核对原始要求、结果和依据，再作决定。', '不要同时委托和手动签收。')
  }
  if (missing.length) {
    if (m?.files.some(f => f.state === 'unreadable'))
      return step('检查接收方的文件权限和版本，恢复后重新验读。', '不要覆盖原件或代填摘要。')
    return step('用 assist supply 补交缺件并核对清单。', '不要重建原单或覆盖已交付文件。')
  }
  if (t.status === 'pending') return step('核实专用会话空闲、无草稿后登记投递。', '不要重复建单。')
  if (m?.files.some(f => f.state === 'delivered'))
    return step('请接收方读取已交付材料并回报各文件摘要。', '不要代填摘要或重发任务。', t.to)
  if (canExpect(t)) return step('核对接收方独立提交的预期和依据，再锁定。', '不要提前公开实际材料。', t.to)
  if (m?.independent && !m.released)
    return step('核对已锁定的预期和授权，再决定是否开放实际材料。', '不要代替本人批准开放。')
  return step(m?.independent ? '等待接收方比对实际材料，提交复核报告。' : '等待接收方交付结果。',
    '已确认发送，不要重投。', t.to, overdue)
}
