import type { Board } from '../shared/model.ts'
import { report } from './report.ts'

// Count elapsed wall time once. Approval windows and file incidents can overlap
// a hold, and the last status change is not evidence of time spent blocked.
function waitingTime(windows: { at: number; durationMs: number | null }[], asOf: number) {
  let total = 0, end = 0
  for (const { at, durationMs } of windows.sort((a, b) => a.at - b.at)) {
    if (durationMs === null || at + durationMs > asOf) return null
    total += Math.max(0, at + durationMs - Math.max(end, at))
    end = Math.max(end, at + durationMs)
  }
  return total
}

export function retrospective(board: Board, externalId: string, attemptId: string, asOf: number) {
  const projectId = 'yakusokux-qa'
  const trace = report(board, 'find', '', { projectId, externalId, attemptId, trace: true }, asOf)
  if (!('current' in trace)) throw new Error('无法读取本次交接追溯')

  // Project only public workflow facts. Never include task details, notes,
  // file paths, manifests, hashes, answers or another attempt's diagnostics.
  const rounds = trace.matches.map(t => {
    const { round, kind, materialVersion } = t.context!
    const { id, from, to, status, createdAt, updatedAt, holds, supplement, diagnosticsTruncated } = t
    const open = !['accepted', 'cancelled', 'rejected'].includes(status) && supplement?.outcome !== 'round-created'
    const gaps = (t.materials?.files ?? []).filter(f => f.state !== 'read')
      .map(({ key, phase, version, state }) => ({ key, phase, version, state }))
    const milestones = t.history.filter(e => !['hold', 'approval', 'request-supplement'].includes(e.action) &&
      !e.action.startsWith('resume')).map(({ action, at }) => ({ action, at }))
    const diagnostics = t.diagnostics.map(e => ({
      at: e.at, version: e.version, phase: e.phase, operation: e.operation, code: e.code, count: 1 + (e.repeats ?? 0),
      ...(e.key && { key: e.key }), ...(e.lastAt !== undefined && { lastAt: e.lastAt }),
      ...(e.operation === 'files' && { outcome: e.outcome, durationMs: e.durationMs })
    }))
    return { id, round, kind: kind ?? 'initial', materialVersion, from, to, status, open, createdAt, updatedAt,
      milestones, holds, supplement, gaps, pendingWrite: !!t.pendingWrite, diagnostics, diagnosticsTruncated }
  })

  const holds = rounds.flatMap(r => r.holds)
  const returns = rounds.flatMap(r => r.supplement ? [r.supplement] : [])
  const diagnostics = rounds.flatMap(r => r.diagnostics)
  const missingHistory = trace.matches.some(r => r.history.length !== r.version ||
    (r.status === 'held' && r.holds.at(-1)?.outcome !== 'held') || (r.status === 'returned' && !r.supplement))
  const summary = {
    openRounds: rounds.filter(r => r.open).map(r => r.id),
    holds: holds.length, returns: returns.length,
    holdOrReturnMs: !rounds.length || missingHistory ? null : waitingTime([...holds, ...returns], asOf),
    creationRetries: diagnostics.filter(d => d.operation === 'create').reduce((n, d) => n + d.count, 0),
    refusedOperations: diagnostics.filter(d => d.operation !== 'create' && d.operation !== 'files')
      .reduce((n, d) => n + d.count, 0),
    fileIncidents: diagnostics.filter(d => d.operation === 'files').length,
    diagnosticsTruncated: rounds.some(r => r.diagnosticsTruncated)
  }
  const suggestions: string[] = []
  if (!rounds.length) suggestions.push('未见本次关联交接。请核对原单和尝试号，不能据此判断是否执行了测试。')
  if (summary.creationRetries || summary.refusedOperations)
    suggestions.push('按轮查看操作和拦截码，重试前先查原单状态、版本与已登记步骤。建单重试不代表重复投递。')
  if (summary.fileIncidents || rounds.some(r => r.pendingWrite))
    suggestions.push('核对同号文件与发布记录，区分已恢复和仍未核实的异常，不覆盖原件。')
  if (rounds.some(r => r.gaps.some(f => f.state !== 'delivered') ||
    r.milestones.some(e => e.action === 'supply' || e.action === 'unreadable')))
    suggestions.push('交接前按阶段核对清单、版本和读取权限，区分同版缺件、发布未完成与未验读。')
  if (returns.length)
    suggestions.push('核对退补前提和排除条件是否沿用，退补等待只计至补件单创建，后续处理另看下一轮。')
  if (holds.some(h => h.source))
    suggestions.push('在提示词中标明需本人审核的步骤和恢复条件，保留人工授权。')
  if (holds.some(h => !h.source))
    suggestions.push('对照暂停所在环节核实占用或异常原因，恢复前确认上次操作是否已经生效。')
  if (missingHistory) suggestions.push('交接历史不完整，保留可核实的记录，暂停与退补总耗时未知。')
  if (summary.diagnosticsTruncated) suggestions.push('诊断记录已截断，相关计数仅代表保留的记录。')
  const workspace = { listening: board.listening, paused: board.paused, issues: board.problems.length }
  if (!workspace.listening || workspace.issues)
    suggestions.push('停服前工作区有异常。按原单核对未关联文件和监听状态，不以关联单数量推断是否已收齐。')
  return { projectId, externalId, attemptId, asOf, workspace, current: trace.current, summary, rounds, suggestions }
}
